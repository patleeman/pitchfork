import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createAskStreamSanitizer,
  isAttentionId,
  parseAskDirective,
  stripTrailingIncompleteAskDirective,
  type ThreadId,
} from "@pitchfork/core";
import {
  CORE_SUPERVISOR_EAGER_MCP_TOOLS,
  ExtensionHost,
  isPotentialSilentOutputPrefix,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  parseSilentOutput,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { applyLedgerMigrations, openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMonologueExtension } from "../src/extensions/monologue.js";
import {
  createPushNotificationsExtension,
  isWithinQuietHours,
  pushNotificationsFor,
} from "../src/extensions/push-notifications.js";
import { createSecretsExtension } from "../src/extensions/secrets.js";
import { runAttentionBackstopCheck } from "../src/extensions/triage.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pf-att-s1-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTestRuntime(dataDir: string) {
  const store = openDataStore(dataDir);
  const wiki = new GitWikiStore(path.join(dataDir, "wiki"));
  const providers = new ProviderRegistry();
  providers.register(
    new MockProviderAdapter("fake", async function* ({ input }) {
      yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
      yield { kind: "turn_completed", status: "completed", finalText: "ok" };
    }),
  );
  const runtime = new PitchforkRuntime({
    store,
    wiki,
    providers,
    config: resolveRuntimeConfig({
      defaultProvider: "fake",
      worktreeRoot: path.join(dataDir, "worktrees"),
      attention: { pushGraceMs: 0, idleDebounceMs: 0 },
    }),
  });
  const mcp = new PitchforkMcpServer(runtime);
  const extensions = new ExtensionHost({ runtime, mcp, dataDir });
  return { store, wiki, runtime, mcp, extensions };
}

describe("Slice 1 — ::ask directive parser", () => {
  it("parses valid ::ask directive and strips raw syntax from prose", () => {
    const md = [
      "I prepared the release notes.",
      '::ask{title="Push squashed history?" options="Clean HEAD|Scrub all" topic="top_rel" urgent="true"}',
    ].join("\n");
    const parsed = parseAskDirective(md);
    expect(parsed.cleanMarkdown).toBe("I prepared the release notes.");
    expect(parsed.asks).toHaveLength(1);
    expect(parsed.ask).toMatchObject({
      title: "Push squashed history?",
      topic: "top_rel",
      urgent: true,
      options: [
        { id: "clean_head", label: "Clean HEAD" },
        { id: "scrub_all", label: "Scrub all" },
      ],
    });
  });

  it("exempts top-level, list-nested, blockquote-nested code fences and inline backticks", () => {
    const md = [
      'Inline example: `::ask{title="Inline ignore"}`',
      "",
      "Multiline `open code",
      '::ask{title="Multiline inline ignore"}',
      "close code`",
      "",
      "```text",
      '::ask{title="Fenced ignore"}',
      "```",
      "",
      "- Item:",
      "  ```md",
      '  ::ask{title="List fence ignore"}',
      "  ```",
      "",
      "> ```md",
      '> ::ask{title="Quote fence ignore"}',
      "> ```",
    ].join("\n");
    const parsed = parseAskDirective(md);
    expect(parsed.asks).toHaveLength(0);
    expect(parsed.cleanMarkdown).toBe(md);
  });

  it("fails closed on malformed directives and caps options at 4", () => {
    expect(parseAskDirective('::ask{options="A|B"}').asks).toHaveLength(0);
    expect(parseAskDirective('::ask{title="Unclosed').asks).toHaveLength(0);
    expect(parseAskDirective('::ask{title="Bad urgent" urgent="maybe"}').asks).toHaveLength(0);
    expect(parseAskDirective('foo::ask{title="Not start"}').asks).toHaveLength(0);

    const capped = parseAskDirective('::ask{title="Pick one" options="A|B|C|D|E|F"}');
    expect(capped.ask?.options).toHaveLength(4);
  });

  it("strips trailing incomplete ::ask during streaming outside code fences (including inline and partial tokens)", () => {
    expect(stripTrailingIncompleteAskDirective('Done.\n::ask{title="Half')).toBe("Done.");
    expect(stripTrailingIncompleteAskDirective("Done.\n::ask")).toBe("Done.");
    expect(stripTrailingIncompleteAskDirective("Done.\n::as")).toBe("Done.");
    expect(stripTrailingIncompleteAskDirective('Done. ::ask{title="Half')).toBe("Done.");
    const fenced = '```\n::ask{title="Inside fence';
    expect(stripTrailingIncompleteAskDirective(fenced)).toBe(fenced);

    // Split-chunk streaming sanitizer never leaks partial ::ask syntax across chunk boundaries.
    const san = createAskStreamSanitizer();
    const out =
      san.push("All ready. ") +
      san.push("::a") +
      san.push("sk{") +
      san.push('title="Ship?') +
      san.push('"}') +
      san.flush();
    expect(out.trimEnd()).toBe("All ready.");
    expect(out).not.toContain("::ask");
    expect(out).not.toContain("Ship?");

    // Punctuation-adjacent split-chunk directive and reset() must also behave cleanly.
    san.reset();
    const punctOut =
      san.push("Hi!") +
      san.push("::a") +
      san.push("sk{") +
      san.push('title="Ship?"') +
      san.push("}") +
      san.flush();
    expect(punctOut).toBe("Hi!");
    san.push("::ask{");
    san.reset();
    expect(san.push("Replacement")).toBe("Replacement");
  });
});

describe("Slice 1 — ::silent parser with legacy fallback", () => {
  it("parses ::silent and ::silent{reason=...} plus legacy <silent/>", () => {
    expect(parseSilentOutput("::silent")).toEqual({ silent: true });
    expect(parseSilentOutput('::silent{reason="waiting on 2 siblings (<16ms)"}')).toEqual({
      silent: true,
      note: "waiting on 2 siblings (<16ms)",
    });
    expect(parseSilentOutput("<silent/>")).toEqual({ silent: true });
    expect(parseSilentOutput("<silent>legacy note</silent>")).toEqual({
      silent: true,
      note: "legacy note",
    });
    expect(parseSilentOutput("Done! ::silent")).toEqual({ silent: false });
    expect(parseSilentOutput('::silent{reason="x"} extra prose')).toEqual({ silent: false });
  });

  it("handles streaming prefix detection for both ::silent and legacy <silent", () => {
    expect(isPotentialSilentOutputPrefix("::sil")).toBe(true);
    expect(isPotentialSilentOutputPrefix('::silent{reason="still typing')).toBe(true);
    expect(isPotentialSilentOutputPrefix("::ask")).toBe(false);
    expect(isPotentialSilentOutputPrefix("<sil")).toBe(true);
    expect(isPotentialSilentOutputPrefix("Hello")).toBe(false);
  });
});

describe("Slice 1 — Migration v16 idempotent backfill", () => {
  it("backfills pending approvals and open inbox_items while skipping wiki proposals", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "ledger.db");
    const db = new DatabaseSync(dbPath);
    applyLedgerMigrations(db);

    const now = "2027-01-01T12:00:00.000Z";
    db.prepare(
      `INSERT INTO approvals (id, thread_key, thread_id, segment_id, source, status, request_json, created_at)
       VALUES (?, 'main', NULL, NULL, 'provider', 'pending', ?, ?)`,
    ).run(
      "apr_01LEGACYPROVIDER00000001",
      JSON.stringify({ kind: "approval", title: "Run deploy?" }),
      now,
    );
    db.prepare(
      `INSERT INTO approvals (id, thread_key, thread_id, segment_id, source, status, request_json, created_at)
       VALUES (?, 'main', NULL, NULL, 'ask_human', 'pending', ?, ?)`,
    ).run(
      "apr_01LEGACYASKHUMAN00000002",
      JSON.stringify({
        kind: "user_question",
        question: "Pick target?",
        options: ["Staging", "Prod"],
        blocking: false,
      }),
      now,
    );
    db.prepare(
      `INSERT INTO inbox_items (id, source_kind, source_id, source_version, owner_id, priority, wake_tier, title, body, payload_json, status, created_at, updated_at)
       VALUES (?, 'breaker', 'brk_1', '1', 'main', 10, 'urgent', 'Breaker tripped', 'Worker stalled', '{"topicId":"top_ops"}', 'queued', ?, ?)`,
    ).run("inb_brk_1", now, now);
    db.prepare(
      `INSERT INTO inbox_items (id, source_kind, source_id, source_version, owner_id, priority, wake_tier, title, body, payload_json, status, created_at, updated_at)
       VALUES (?, 'wiki', 'prp_1', '1', 'main', 30, 'batched', 'Wiki proposal', 'Auto handled', '{}', 'queued', ?, ?)`,
    ).run("inb_wiki_1", now, now);
    db.prepare(
      `INSERT INTO inbox_items (id, source_kind, source_id, source_version, owner_id, priority, wake_tier, title, body, payload_json, status, created_at, updated_at)
       VALUES (?, 'approval', 'apr_01LEGACYPROVIDER00000001', '1', 'main', 10, 'urgent', 'Dup approval', '', '{}', 'queued', ?, ?)`,
    ).run("inb_apr_dup", now, now);

    // Re-run v16 backfill by deleting only migration 16 row and re-applying migrations.
    db.prepare("DELETE FROM schema_migrations WHERE version = 16").run();
    applyLedgerMigrations(db);
    // Run a second time to assert strict idempotency via uq_attention_legacy_ref.
    db.prepare("DELETE FROM schema_migrations WHERE version = 16").run();
    applyLedgerMigrations(db);

    const rows = db
      .prepare("SELECT * FROM attention_items ORDER BY legacy_ref ASC")
      .all() as Array<{
      id: string;
      kind: string;
      legacy_ref: string;
      topic_id: string | null;
      blocking: number;
      urgent: number;
    }>;
    // Every backfilled ID must be a valid att_<ULID> usable through REST and Discuss validation!
    for (const row of rows) {
      expect(isAttentionId(row.id)).toBe(true);
    }
    expect(rows.map((r) => ({ ref: r.legacy_ref, kind: r.kind, topic: r.topic_id }))).toEqual([
      { ref: "apr_01LEGACYASKHUMAN00000002", kind: "decision", topic: null },
      { ref: "apr_01LEGACYPROVIDER00000001", kind: "approval", topic: null },
      { ref: "inb_brk_1", kind: "notice", topic: "top_ops" },
    ]);

    // Provider user_question must backfill as decision (not approval).
    db.prepare(
      `INSERT INTO approvals (id, thread_key, thread_id, segment_id, source, status, request_json, created_at)
       VALUES (?, 'main', NULL, NULL, 'provider', 'pending', ?, ?)`,
    ).run(
      "apr_01LEGACYPROVQ00000000003",
      JSON.stringify({ kind: "user_question", question: "Pick env?" }),
      now,
    );
    db.prepare("DELETE FROM schema_migrations WHERE version = 16").run();
    applyLedgerMigrations(db);
    const provQ = db
      .prepare("SELECT id, kind FROM attention_items WHERE legacy_ref = ?")
      .get("apr_01LEGACYPROVQ00000000003") as { id: string; kind: string };
    expect(isAttentionId(provQ.id)).toBe(true);
    expect(provQ.kind).toBe("decision");

    db.close();
  });
});

describe("Slice 1 — Eager ask_human, validation, security & Discuss semantics", () => {
  it("promotes ask_human into eager tools (net 11) and removes retired inbox tools", async () => {
    expect(CORE_SUPERVISOR_EAGER_MCP_TOOLS).toContain("ask_human");
    expect(CORE_SUPERVISOR_EAGER_MCP_TOOLS).not.toContain("inbox_list");
    expect(CORE_SUPERVISOR_EAGER_MCP_TOOLS).not.toContain("inbox_resolve");
    expect(CORE_SUPERVISOR_EAGER_MCP_TOOLS).toHaveLength(11);

    const dir = makeTempDir();
    const { store, runtime, mcp, extensions } = createTestRuntime(dir);
    await extensions.register(createSecretsExtension());
    await extensions.register(createPushNotificationsExtension());
    await extensions.register(createMonologueExtension());

    const mainToken = runtime.tokens.issue({
      ownerId: "main",
      role: "supervisor",
      ownedWikiScopes: ["/"],
    });
    const listResp = await mcp.handleRequest(mainToken, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    const names = ((listResp.result as { tools: Array<{ name: string }> }).tools ?? []).map(
      (t) => t.name,
    );
    for (const retired of [
      "inbox_list",
      "inbox_resolve",
      "inbox_enqueue",
      "inbox_claim",
      "inbox_snooze",
      "monologue_escalate",
      "alerts_send",
      "alerts_list",
      "alerts_config",
      "secrets_request",
    ]) {
      expect(names).not.toContain(retired);
    }
    expect(names).toContain("ask_human");
    expect(names).toContain("monologue_resume");
    expect(names).toContain("notify_send");
    expect(names).toContain("secrets_list");

    await extensions.stopAll();
    store.close();
  });

  it("enforces role checks, secret validation/redaction, cooldown dedupe, nudge cap, and Discuss invariants", async () => {
    const dir = makeTempDir();
    const { store, runtime, extensions } = createTestRuntime(dir);
    await extensions.register(createSecretsExtension());
    await extensions.startServices();

    const mainClaims = {
      ownerId: "main" as const,
      role: "supervisor" as const,
      ownedWikiScopes: ["/"],
    };
    const workerClaims = {
      ownerId: "thr_01WORKER0000000000000001" as ThreadId,
      role: "worker" as const,
      ownedWikiScopes: [],
    };

    // Workers cannot call ask_human.
    await expect(
      runtime.askHuman(workerClaims, { kind: "decision", title: "Can I?" }),
    ).rejects.toThrow(/cannot call ask_human/i);

    // Invalid secret names and unsafe env_file paths are rejected.
    await expect(
      runtime.askHuman(mainClaims, {
        kind: "secret",
        title: "Need key",
        secret: { name: "bad-name" },
      }),
    ).rejects.toThrow(/Invalid secret name/i);
    await expect(
      runtime.askHuman(mainClaims, {
        kind: "secret",
        title: "Need key",
        secret: { name: "VALID_KEY", envFile: "/etc/.env" },
      }),
    ).rejects.toThrow(/Unsafe env_file/i);

    // Valid secret fulfills directly into vault/dotenv without leaking value to DB or ledger.
    const envPath = path.join(dir, ".env");
    const secretVal = "super_secret_token_value_999";
    const secRes = await runtime.askHuman(mainClaims, {
      kind: "secret",
      title: "Provide API key",
      secret: { name: "DEMO_API_KEY", envFile: envPath, injectThreads: true },
    });
    const secId = secRes.attention!.id;

    // ACK on secret returns 409 conflict.
    await expect(runtime.ackAttention(secId)).rejects.toThrow(/Cannot acknowledge/i);
    // Discuss keeps secret OPEN.
    const secDiscuss = await runtime.applyReplyToAttention(secId, "Where do I find it?");
    expect(secDiscuss?.resolved).toBe(false);
    expect(store.ledger.getAttentionItem(secId)?.status).toBe("open");

    // Fulfill secret -> dotenv written 0600, value NEVER in DB or ledger.
    const fulfilled = await runtime.fulfillAttentionSecret(secId, secretVal);
    expect(fulfilled.status).toBe("fulfilled");
    expect(fs.readFileSync(envPath, "utf8")).toContain(`DEMO_API_KEY=${secretVal}`);
    const ledgerDump = JSON.stringify(store.ledger.readTail(50));
    expect(ledgerDump).not.toContain(secretVal);
    expect(JSON.stringify(fulfilled)).not.toContain(secretVal);

    // Notice dedupe + durable cooldown.
    const n1 = await runtime.askHuman(mainClaims, {
      kind: "notice",
      title: "Disk near full",
      body: "90% used",
      dedupeKey: "disk:root",
      cooldownHours: 24,
      urgent: true,
    });
    const n2 = await runtime.askHuman(mainClaims, {
      kind: "notice",
      title: "Disk near full",
      body: "91% used",
      dedupeKey: "disk:root",
      cooldownHours: 24,
      urgent: true,
    });
    expect(n2.deduped).toBe(true);
    expect(store.ledger.getAttentionItem(n1.attention!.id)?.occurrenceCount).toBe(2);

    // Resolve notice via Discuss -> acknowledged.
    const noticeDiscuss = await runtime.applyReplyToAttention(n1.attention!.id, "On it");
    expect(noticeDiscuss?.resolved).toBe(true);
    expect(noticeDiscuss?.item.status).toBe("acknowledged");

    // Cooldown still suppresses duplicates after resolution.
    const n3 = await runtime.askHuman(mainClaims, {
      kind: "notice",
      title: "Disk near full",
      dedupeKey: "disk:root",
      cooldownHours: 24,
      urgent: true,
    });
    expect(n3.deduped).toBe(true);
    expect(n3.attention?.id).toBe(n1.attention!.id);

    // Non-blocking non-urgent decision enforces 2/day/topic cap; urgent notice bypasses cap.
    const d1 = await runtime.askHuman(mainClaims, {
      kind: "decision",
      title: "Question one alpha",
      topicId: "top_cap",
      blocking: false,
      skipHistoryDedupe: true,
    });
    const d2 = await runtime.askHuman(mainClaims, {
      kind: "decision",
      title: "Question two beta",
      topicId: "top_cap",
      blocking: false,
      skipHistoryDedupe: true,
    });
    const d3 = await runtime.askHuman(mainClaims, {
      kind: "decision",
      title: "Question three gamma",
      topicId: "top_cap",
      blocking: false,
      skipHistoryDedupe: true,
    });
    expect(d1.attention).toBeDefined();
    expect(d2.attention).toBeDefined();
    expect(d3.skippedReason).toMatch(/Daily nudge cap/i);

    const urgentBypass = await runtime.askHuman(mainClaims, {
      kind: "notice",
      title: "Production outage",
      topicId: "top_cap",
      urgent: true,
    });
    expect(urgentBypass.attention).toBeDefined();

    // Discuss on decision resolves it as answered.
    const decDiscuss = await runtime.applyReplyToAttention(d1.attention!.id, "Go with option A");
    expect(decDiscuss?.resolved).toBe(true);
    expect(decDiscuss?.item.status).toBe("answered");

    // Approval forces blocking=true AND urgent=true even when urgent:false is passed!
    const aprPromise = runtime.askHuman(mainClaims, {
      kind: "approval",
      title: "Delete prod table?",
      blocking: false,
      urgent: false,
    });
    await new Promise((r) => setTimeout(r, 10));
    const openApr = store.ledger
      .listAttentionItems({ status: "open" })
      .find((i) => i.kind === "approval")!;
    expect(openApr.blocking).toBe(true);
    expect(openApr.urgent).toBe(true);
    await expect(runtime.ackAttention(openApr.id)).rejects.toThrow(/Cannot acknowledge/i);
    const aprDiscuss = await runtime.applyReplyToAttention(openApr.id, "Why is this needed?");
    expect(aprDiscuss?.resolved).toBe(false);
    expect(store.ledger.getAttentionItem(openApr.id)?.status).toBe("open");
    await runtime.approveAttention(openApr.id, { decision: "deny", reason: "No" });
    const aprDone = await aprPromise;
    expect(aprDone.attention?.status).toBe("denied");

    // Ordering: urgent items come before non-urgent, oldest first.
    const ordered = store.ledger.listAttentionItems({ status: "open" });
    expect(ordered[0]?.urgent).toBe(true);

    // Discarding a thread cancels its open blocking attention items.
    const child = await runtime.forkThread(mainClaims, {
      title: "Worker",
      goal: "Test cancel",
      role: "worker",
      prompt: "wait",
      wikiPaths: [],
    });
    const childBlocked = runtime.createAttention({
      kind: "decision",
      source: "ask_human",
      threadId: child.id,
      title: "Blocked choice",
      blocking: true,
    });
    await runtime.discardThread(mainClaims, child.id, "No longer needed");
    expect(store.ledger.getAttentionItem(childBlocked.item.id)?.status).toBe("cancelled");

    await extensions.stopAll();
    store.close();
  });
});

describe("Slice 1 — SystemOne backstop & merged push quiet hours", () => {
  it("scores needs_attention and is_urgent with stricter urgency threshold", async () => {
    const r1 = await runAttentionBackstopCheck({
      text: "Should I merge branch A or branch B?",
      endpoint: "http://127.0.0.1:4000/v1/systemone",
      model: "jev-1.14",
      fetchSystemOne: vi.fn(async () => ({
        model: "jev-1.14",
        latencyMs: 90,
        response: {
          model: "jev-1.14",
          answers: {
            needs_attention: { type: "noul" as const, noul: 0.85 },
            is_urgent: { type: "noul" as const, noul: 0.2 },
          },
        },
      })),
    });
    expect(r1?.needsAttention).toBe(true);
    expect(r1?.isUrgent).toBe(false);
    expect(r1?.kind).toBe("decision");

    const r2 = await runAttentionBackstopCheck({
      text: "Database disk is completely full and writes are failing now.",
      endpoint: "http://127.0.0.1:4000/v1/systemone",
      model: "jev-1.14",
      fetchSystemOne: vi.fn(async () => ({
        model: "jev-1.14",
        latencyMs: 90,
        response: {
          model: "jev-1.14",
          answers: {
            needs_attention: { type: "noul" as const, noul: 0.92 },
            is_urgent: { type: "noul" as const, noul: 0.95 },
          },
        },
      })),
    });
    expect(r2?.needsAttention).toBe(true);
    expect(r2?.isUrgent).toBe(true);
    expect(r2?.kind).toBe("notice");
  });

  it("handles same-day and overnight quiet hours, webhook dispatch, cooldown, urgent breakthrough, and durable dedupe", async () => {
    const night = new Date("2027-01-01T23:30:00");
    expect(isWithinQuietHours(night, "22:00", "08:00")).toBe(true);
    const morning = new Date("2027-01-01T10:00:00");
    expect(isWithinQuietHours(morning, "22:00", "08:00")).toBe(false);
    const lunch = new Date("2027-01-01T12:30:00");
    expect(isWithinQuietHours(lunch, "12:00", "13:00")).toBe(true);

    const http = await import("node:http");
    const received: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(200);
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;
    const webhookUrl = `http://127.0.0.1:${port}/hook`;

    const dir = makeTempDir();
    const { SettingsStore } = await import("../src/settings.js");
    const settings = new SettingsStore(dir);
    settings.update({
      extensions: {
        "push-notifications": {
          minSeverity: "warn",
          webhookUrl,
          quietStart: "22:00",
          quietEnd: "08:00",
          cooldownSec: 60,
        },
      },
    });
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        defaultProvider: "fake",
        worktreeRoot: path.join(dir, "worktrees"),
        attention: { pushGraceMs: 0, idleDebounceMs: 0 },
      }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const extensions = new ExtensionHost({ runtime, mcp, dataDir: dir, settings });

    try {
      await extensions.register(
        createPushNotificationsExtension({ now: () => new Date("2027-01-01T23:30:00") }),
      );
      await extensions.startServices();

      const ctrl = pushNotificationsFor(runtime)!;
      // Non-urgent warn dispatch is suppressed during quiet hours!
      const warnRes = await ctrl.dispatch({
        severity: "warn",
        title: "Non-urgent FYI",
        body: "Should wait",
      });
      expect(warnRes.sent).toBe(0);
      expect(warnRes.skippedReason).toContain("quiet-hours");
      expect(received).toHaveLength(0);

      // Urgent attention_created BREAKS THROUGH quiet hours!
      runtime.createAttention({
        kind: "notice",
        source: "monologue",
        threadId: "main",
        title: "Critical failure",
        body: "Disk full",
        urgent: true,
      });
      await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 2_000 });
      expect(received[0]?.["title"]).toBe("Critical failure");

      // Restarting extension service does NOT duplicate delivery (durable attention_push_delivery).
      await extensions.stopAll();
      const extensions2 = new ExtensionHost({ runtime, mcp, dataDir: dir, settings });
      await extensions2.register(
        createPushNotificationsExtension({ now: () => new Date("2027-01-01T23:35:00") }),
      );
      await extensions2.startServices();
      await new Promise((r) => setTimeout(r, 50));
      expect(received).toHaveLength(1);

      // Escalating an existing non-urgent open item to urgent triggers push delivery ONCE via attention_updated.
      const nonUrgent = runtime.createAttention({
        kind: "notice",
        source: "monologue",
        threadId: "main",
        title: "Queue growing",
        body: "Watching depth",
        urgent: false,
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(received).toHaveLength(1);
      runtime.setAttentionUrgencyHandler(async () => true);
      await runtime.evaluateAttentionUrgency(nonUrgent.item.id, "Critical outage now");
      await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 2_000 });
      expect(received[1]?.["title"]).toBe("Queue growing");

      await extensions2.stopAll();
    } finally {
      store.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("enforces fail-closed HTTP 400 on malformed approve, symlink/redaction secret hardening, atomic actions, and task re-entry", async () => {
    const { startPitchforkDaemon } = await import("../src/server.js");
    const { loadDaemonConfig } = await import("../src/config.js");
    const dir = makeTempDir();
    const cmdLog = path.join(dir, "push-cmd.log");
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("fake", async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "turn_completed", status: "completed", finalText: "ok" };
      }),
    );
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "s1-review-tok",
        defaultProvider: "fake",
      }),
      providers,
    });
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer s1-review-tok",
    };

    try {
      // 1. Approval REST endpoint rejects missing / invalid / empty decision with HTTP 400 (never fails open).
      const aprPromise = daemon.runtime.askHuman(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        { kind: "approval", title: "Deploy prod?" },
      );
      await new Promise((r) => setTimeout(r, 15));
      const apr = daemon.runtime.store.ledger
        .listAttentionItems({ status: "open" })
        .find((i) => i.kind === "approval")!;
      for (const badBody of [{}, { decision: "maybe" }, { decision: 123 }]) {
        const badRes = await fetch(
          `${daemon.baseUrl}/api/v1/attention/${encodeURIComponent(apr.id)}/approve`,
          { method: "POST", headers, body: JSON.stringify(badBody) },
        );
        expect(badRes.status).toBe(400);
        expect(daemon.runtime.store.ledger.getAttentionItem(apr.id)?.status).toBe("open");
      }
      // Explicit deny resolves cleanly.
      const denyRes = await fetch(
        `${daemon.baseUrl}/api/v1/attention/${encodeURIComponent(apr.id)}/approve`,
        { method: "POST", headers, body: JSON.stringify({ decision: "deny", reason: "Hold" }) },
      );
      expect(denyRes.status).toBe(200);
      await aprPromise;

      // 2. Secret hardening: existing world-readable dotenv gets chmod 0600; symlink target AND
      //    symlinked ancestor + nonexistent subdir rejected; no auto-copy to new env_file.
      const origEnv = path.join(dir, "orig.env");
      const otherEnv = path.join(dir, "other.env");
      const symEnv = path.join(dir, "link.env");
      const symEtc = path.join(dir, "sym-etc");
      fs.writeFileSync(origEnv, "FOO=bar\n", { mode: 0o644 });
      fs.symlinkSync(origEnv, symEnv);
      fs.symlinkSync("/etc", symEtc);
      await expect(
        daemon.runtime.askHuman(
          { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
          { kind: "secret", title: "Sym", secret: { name: "SYM_KEY", envFile: symEnv } },
        ),
      ).rejects.toThrow(/symlink/i);
      await expect(
        daemon.runtime.askHuman(
          { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
          {
            kind: "secret",
            title: "SymAncestor",
            secret: {
              name: "SYM_ANC_KEY",
              envFile: path.join(symEtc, "nonexistent-sub", ".env"),
            },
          },
        ),
      ).rejects.toThrow(/forbidden/i);
      const sec = await daemon.runtime.askHuman(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        { kind: "secret", title: "Key", secret: { name: "HARDENED_KEY", envFile: origEnv } },
      );
      await daemon.runtime.fulfillAttentionSecret(sec.attention!.id, "topsecret-42");
      expect(fs.statSync(origEnv).mode & 0o777).toBe(0o600);
      const reReq = await daemon.runtime.askHuman(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        { kind: "secret", title: "Copy?", secret: { name: "HARDENED_KEY", envFile: otherEnv } },
      );
      expect(reReq.reconciledEnvFile).toBeNull();
      expect(fs.existsSync(otherEnv)).toBe(false);

      // 3. Atomic action guard: open_url rejected on approval/secret; concurrent custom action rejected with 409.
      const badOpen = daemon.runtime.createAttention({
        kind: "approval",
        source: "ask_human",
        threadId: "main",
        title: "Protected",
        blocking: true,
        action: { label: "Open", kind: "open_url", target: "https://example.com" },
      });
      await expect(daemon.runtime.executeAttentionAction(badOpen.item.id)).rejects.toThrow(
        /Cannot complete/i,
      );

      let releaseAction!: () => void;
      let calls = 0;
      daemon.runtime.setAttentionActionHandler("retry_thread", async () => {
        calls++;
        await new Promise<void>((r) => {
          releaseAction = r;
        });
        return { ok: true, summary: "retried" };
      });
      const actItem = daemon.runtime.createAttention({
        kind: "notice",
        source: "reconciler",
        threadId: "main",
        title: "Retry?",
        action: { label: "Retry", kind: "retry_thread", target: "thr_1" },
      });
      const p1 = daemon.runtime.executeAttentionAction(actItem.item.id);
      await new Promise((r) => setTimeout(r, 10));
      await expect(daemon.runtime.executeAttentionAction(actItem.item.id)).rejects.toThrow(
        /already in progress/i,
      );
      releaseAction();
      await p1;
      expect(calls).toBe(1);

      // 4. Real push command delivery works through merged push-notifications.ts.
      await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          extensions: {
            "push-notifications": {
              minSeverity: "warn",
              command: `echo "$PITCHFORK_ALERT_TITLE" >> "${cmdLog}"`,
            },
          },
        }),
      });
      daemon.runtime.createAttention({
        kind: "notice",
        source: "monologue",
        threadId: "main",
        title: "CmdDeliveryWorks",
        body: "testing command",
        urgent: true,
      });
      await vi.waitFor(
        () =>
          expect(fs.existsSync(cmdLog) && fs.readFileSync(cmdLog, "utf8")).toContain(
            "CmdDeliveryWorks",
          ),
        { timeout: 2_000 },
      );

      // 5. Discuss rejects invalid chat send (empty text -> HTTP 400) without resolving the open decision.
      const disc = daemon.runtime.createAttention({
        kind: "decision",
        source: "ask_human",
        threadId: "main",
        title: "Keep me open on bad send",
      });
      const badSend = await fetch(`${daemon.baseUrl}/api/v1/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "   ", replyToAttentionId: disc.item.id }),
      });
      expect(badSend.status).toBeGreaterThanOrEqual(400);
      expect(daemon.runtime.store.ledger.getAttentionItem(disc.item.id)?.status).toBe("open");

      // 6. Blocking dedupe does NOT orphan approval/waiter (both open AND active cooldown).
      const blk1 = daemon.runtime.askHuman(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          kind: "decision",
          title: "Unique blk",
          blocking: true,
          dedupeKey: "blk:dup:1",
          cooldownHours: 24,
        },
      );
      await new Promise((r) => setTimeout(r, 15));
      const approvalsBefore = daemon.runtime.store.ledger.listApprovals("pending").length;
      const blk2 = await daemon.runtime.askHuman(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          kind: "decision",
          title: "Unique blk",
          blocking: true,
          dedupeKey: "blk:dup:1",
          cooldownHours: 24,
        },
      );
      expect(blk2.deduped).toBe(true);
      expect(daemon.runtime.store.ledger.listApprovals("pending").length).toBe(approvalsBefore);
      await daemon.runtime.answerAttention(blk2.attention!.id, { text: "OK" });
      await blk1;
      // Calling again during cooldown must NOT create a new orphaned approval/waiter!
      const blkCooldown = await daemon.runtime.askHuman(
        { ownerId: "main", role: "supervisor", ownedWikiScopes: ["/"] },
        {
          kind: "decision",
          title: "Unique blk",
          blocking: true,
          dedupeKey: "blk:dup:1",
          cooldownHours: 24,
        },
      );
      expect(blkCooldown.deduped).toBe(true);
      expect(daemon.runtime.store.ledger.listApprovals("pending")).toHaveLength(0);

      // 6b. Provider approval missing live segment / interaction mapping fails closed (409).
      const mainSeg = daemon.runtime.store.ledger.getActiveSegment("main");
      const orphanProvApr = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "provider",
        segmentId:
          mainSeg?.id ??
          daemon.runtime.store.ledger.createSegment({ ownerId: "main", provider: "fake" }).id,
        request: { kind: "approval", title: "Restarted gate", providerInteractionId: "int_gone" },
      });
      await expect(
        daemon.runtime.resolveInteraction(orphanProvApr.id, {
          kind: "approval",
          decision: "allow",
        }),
      ).rejects.toThrow(/no longer live/i);

      // Empty-string providerInteractionId also fails closed (never falls through).
      const emptyIdProvApr = daemon.runtime.store.ledger.createApproval({
        threadId: "main",
        source: "provider",
        request: { kind: "approval", title: "Empty ID gate", providerInteractionId: "" },
      });
      await expect(
        daemon.runtime.resolveInteraction(emptyIdProvApr.id, {
          kind: "approval",
          decision: "allow",
        }),
      ).rejects.toThrow(/no longer live/i);

      // 7. Task re-entering needs_you after resolution opens a brand new attention card.
      const task1 = daemon.runtime.store.ledger.createAttentionItem({
        kind: "notice",
        source: "tasks",
        threadId: "main",
        title: "Task needs you",
        dedupeKey: "task:tsk_reenter_1",
      });
      daemon.runtime.store.ledger.resolveAttentionItem(task1.item.id, "acknowledged");
      const task2 = daemon.runtime.store.ledger.createAttentionItem({
        kind: "notice",
        source: "tasks",
        threadId: "main",
        title: "Task needs you again",
        dedupeKey: "task:tsk_reenter_1",
      });
      expect(task2.created).toBe(true);
      expect(task2.item.id).not.toBe(task1.item.id);
      expect(task2.item.status).toBe("open");
    } finally {
      await daemon.close();
    }
  });
});
