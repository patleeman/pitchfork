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
import { createTasksExtension, tasksStoreFor } from "../src/extensions/tasks.js";
import {
  createTriageExtension,
  extractBackstopQuestion,
  runAttentionBackstopCheck,
} from "../src/extensions/triage.js";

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

describe("Attention queue hygiene — dedupe, thread seal cleanup, auto_detect, supersede & v17 sweep", () => {
  it("dedupes breaker notices per threadId and auto-expires open non-blocking notices on land and discard", async () => {
    const dir = makeTempDir("pf-att-hygiene-");
    const { store, runtime } = createTestRuntime(dir);
    const mainClaims = {
      ownerId: "main" as const,
      role: "supervisor" as const,
      ownedWikiScopes: ["/"],
    };
    try {
      const worker1 = await runtime.forkThread(mainClaims, {
        title: "Landed worker",
        goal: "Finish cleanly",
        role: "worker",
        prompt: "work",
        wikiPaths: [],
      });
      const worker2 = await runtime.forkThread(mainClaims, {
        title: "Discarded worker",
        goal: "Abort cleanly",
        role: "worker",
        prompt: "work",
        wikiPaths: [],
      });

      const b1 = runtime.createAttention({
        kind: "notice",
        source: "reconciler",
        threadId: worker1.id,
        title: "Circuit breaker halted: Landed worker",
        blocking: false,
        urgent: true,
        dedupeKey: `breaker:${worker1.id}`,
      });
      const b2 = runtime.createAttention({
        kind: "notice",
        source: "reconciler",
        threadId: worker1.id,
        title: "Circuit breaker halted: Landed worker",
        blocking: false,
        urgent: true,
        dedupeKey: `breaker:${worker1.id}`,
      });
      expect(b1.created).toBe(true);
      expect(b2.deduped).toBe(true);
      expect(b2.item.id).toBe(b1.item.id);
      expect(store.ledger.getAttentionItem(b1.item.id)?.occurrenceCount).toBe(2);

      // Blocking approval AND blocking secret on worker1 must survive landThread & acknowledgeThread!
      const sec = runtime.createAttention({
        kind: "secret",
        source: "secrets",
        threadId: worker1.id,
        title: "Need deploy token",
        secretMeta: { name: "DEPLOY_TOKEN", injectThreads: false },
        blocking: true,
        urgent: true,
      });
      const apr = runtime.createAttention({
        kind: "approval",
        source: "provider",
        threadId: worker1.id,
        title: "Approve production rollout?",
        blocking: true,
        urgent: true,
      });

      await runtime.landThread(mainClaims, { threadId: worker1.id, summary: "Done" });
      const b1After = store.ledger.getAttentionItem(b1.item.id);
      expect(b1After?.status).toBe("expired");
      expect(b1After?.resolution).toMatchObject({
        actor: "system",
        method: "thread_sealed_cleanup",
      });
      expect(store.ledger.getAttentionItem(sec.item.id)?.status).toBe("open");
      expect(store.ledger.getAttentionItem(apr.item.id)?.status).toBe("open");

      // Acknowledge automation path must also preserve blocking approval/secret while expiring notice.
      const worker3 = await runtime.forkThread(mainClaims, {
        title: "Acknowledged worker",
        goal: "Ack cleanly",
        role: "worker",
        origin: "automation",
        prompt: "work",
        wikiPaths: [],
      });
      store.ledger.updateThread(worker3.id, { status: "ready_to_land" });
      const ackNotice = runtime.createAttention({
        kind: "notice",
        source: "reconciler",
        threadId: worker3.id,
        title: "Circuit breaker halted: Acknowledged worker",
        blocking: false,
        urgent: false,
      });
      const ackSec = runtime.createAttention({
        kind: "secret",
        source: "secrets",
        threadId: worker3.id,
        title: "Need ack token",
        secretMeta: { name: "ACK_TOKEN", injectThreads: false },
        blocking: true,
        urgent: true,
      });
      const ackApr = runtime.createAttention({
        kind: "approval",
        source: "provider",
        threadId: worker3.id,
        title: "Approve ack rollout?",
        blocking: true,
        urgent: true,
      });
      await runtime.acknowledgeAutomationThread(worker3.id, "Reviewed");
      expect(store.ledger.getAttentionItem(ackNotice.item.id)?.status).toBe("expired");
      expect(store.ledger.getAttentionItem(ackSec.item.id)?.status).toBe("open");
      expect(store.ledger.getAttentionItem(ackApr.item.id)?.status).toBe("open");

      const dNotice = runtime.createAttention({
        kind: "notice",
        source: "reconciler",
        threadId: worker2.id,
        title: "Escalated stalled worker: Discarded worker",
        blocking: false,
        urgent: false,
        dedupeKey: `breaker:${worker2.id}`,
      });
      await runtime.discardThread(mainClaims, worker2.id, "Superseded");
      const dAfter = store.ledger.getAttentionItem(dNotice.item.id);
      expect(dAfter?.status).toBe("expired");
      expect(dAfter?.resolution).toMatchObject({
        actor: "system",
        method: "thread_sealed_cleanup",
      });
    } finally {
      store.close();
    }
  });

  it("extracts intact questions with domains/filenames/versions and rejects fragments, status lines, offers, and ::ask coexistence", async () => {
    expect(
      extractBackstopQuestion(
        "I updated `pitchfork.work` and `AGENTS.md` for `v0.1.0`. Should we ship `index.astro` to pitchfork.work now?",
      ),
    ).toBe("Should we ship `index.astro` to pitchfork.work now?");

    expect(
      extractBackstopQuestion(
        "The worker fixing the silent reply bug on Attention and question cards is still running in the background.",
      ),
    ).toBeNull();
    expect(
      extractBackstopQuestion(
        "Say the word if you want me to push `main` and cut a fresh TestFlight build for this iOS fix.",
      ),
    ).toBeNull();
    expect(extractBackstopQuestion("Should I check `pitchfork.work`? Wait — `work`?")).toBe(
      "Should I check `pitchfork.work`?",
    );
    expect(extractBackstopQuestion("Updated `pitchfork.work` (e.g. `AGENTS.md`).")).toBeNull();
    expect(
      extractBackstopQuestion('Ready to ship?\n::ask{title="Ship v0.1.0?" options="Yes|No"}'),
    ).toBeNull();
    // Tilde-fenced code blocks must be stripped and URL trailing punctuation preserved.
    expect(
      extractBackstopQuestion(
        "~~~md\nShould this fenced question be ignored completely?\n~~~\nShould we check https://pitchfork.work?",
      ),
    ).toBe("Should we check https://pitchfork.work?");
    expect(
      extractBackstopQuestion("~~~md\nShould this fenced question be ignored?\n~~~"),
    ).toBeNull();
    // Long genuine question (>140 chars) preserves trailing `…?` and stays <= 120 chars.
    const longQ =
      "Should we ship the updated onboarding wizard, migration banner, mobile wiki folder tree, and desktop theme switcher to production today?";
    expect(longQ.length).toBeGreaterThan(130);
    const truncated = extractBackstopQuestion(longQ);
    expect(truncated).not.toBeNull();
    expect(truncated!.length).toBeLessThanOrEqual(120);
    expect(truncated!.endsWith("…?")).toBe(true);

    const alwaysYes = vi.fn(async () => ({
      model: "jev-1.14",
      latencyMs: 50,
      response: {
        model: "jev-1.14",
        answers: {
          needs_attention: { type: "noul" as const, noul: 0.95 },
          is_urgent: { type: "noul" as const, noul: 0.1 },
        },
      },
    }));

    const statusRes = await runAttentionBackstopCheck({
      text: "The worker fixing the silent reply bug is still running in the background.",
      endpoint: "http://127.0.0.1:4000/v1/systemone",
      model: "jev-1.14",
      fetchSystemOne: alwaysYes,
    });
    expect(statusRes?.needsAttention).toBe(false);

    const askRes = await runAttentionBackstopCheck({
      text: 'Should we ship?\n::ask{title="Ship now?"}',
      endpoint: "http://127.0.0.1:4000/v1/systemone",
      model: "jev-1.14",
      fetchSystemOne: alwaysYes,
    });
    expect(askRes?.needsAttention).toBe(false);
  });

  it("supersedes non-blocking chat decisions on human Main reply while preserving Discuss, scheduled, approval, secret, and blocking items", async () => {
    const dir = makeTempDir("pf-att-supersede-");
    const { store, runtime } = createTestRuntime(dir);
    try {
      const oldAsk = runtime.createAttention({
        kind: "decision",
        source: "ask_directive",
        threadId: "main",
        anchorEntrySeq: 1,
        title: "Old chat question?",
        blocking: false,
        urgent: false,
      }).item;
      const oldAuto = runtime.createAttention({
        kind: "decision",
        source: "auto_detect",
        threadId: "main",
        anchorEntrySeq: 1,
        title: "Auto detected question?",
        blocking: false,
        urgent: false,
      }).item;
      const blkAsk = runtime.createAttention({
        kind: "decision",
        source: "ask_human",
        threadId: "main",
        anchorEntrySeq: 1,
        title: "Blocking gate decision?",
        blocking: true,
        urgent: true,
      }).item;
      const apr = runtime.createAttention({
        kind: "approval",
        source: "provider",
        threadId: "main",
        title: "Approve deploy?",
        blocking: true,
        urgent: true,
      }).item;
      const sec = runtime.createAttention({
        kind: "secret",
        source: "secrets",
        threadId: "main",
        title: "Provide API key",
        secretMeta: { name: "TEST_KEY", injectThreads: false },
        blocking: false,
        urgent: true,
      }).item;

      // Scheduled actor must NOT supersede chat decisions.
      runtime.appendMainHumanEntry("Scheduled check-in", { actor: "scheduled" });
      expect(store.ledger.getAttentionItem(oldAsk.id)?.status).toBe("open");
      expect(store.ledger.getAttentionItem(oldAuto.id)?.status).toBe("open");

      // Tethered Discuss reply must NOT supersede chat decisions.
      runtime.appendMainHumanEntry("Discussing this specific card", {
        replyToAttentionId: oldAsk.id,
      });
      expect(store.ledger.getAttentionItem(oldAsk.id)?.status).toBe("open");
      expect(store.ledger.getAttentionItem(oldAuto.id)?.status).toBe("open");

      // Normal human Main reply supersedes non-blocking ask_directive & auto_detect only.
      runtime.appendMainHumanEntry("Yes, go ahead with option B");
      expect(store.ledger.getAttentionItem(oldAsk.id)?.status).toBe("expired");
      expect(store.ledger.getAttentionItem(oldAsk.id)?.resolution).toMatchObject({
        actor: "system",
        method: "superseded_by_human_reply",
      });
      expect(store.ledger.getAttentionItem(oldAuto.id)?.status).toBe("expired");

      // Protected items remain open.
      expect(store.ledger.getAttentionItem(blkAsk.id)?.status).toBe("open");
      expect(store.ledger.getAttentionItem(apr.id)?.status).toBe("open");
      expect(store.ledger.getAttentionItem(sec.id)?.status).toBe("open");

      // Ordering puts blocking/approval/secret first, then urgent, then newest first.
      const nOld = runtime.createAttention({
        kind: "notice",
        source: "automation",
        threadId: "main",
        title: "Older urgent notice",
        blocking: false,
        urgent: true,
      }).item;
      await new Promise((r) => setTimeout(r, 5));
      const nNew = runtime.createAttention({
        kind: "notice",
        source: "automation",
        threadId: "main",
        title: "Newer urgent notice",
        blocking: false,
        urgent: true,
      }).item;
      const ordered = store.ledger.listAttentionItems({ status: "open" });
      const firstNoticeIdx = ordered.findIndex((i) => i.id === nNew.id);
      const oldNoticeIdx = ordered.findIndex((i) => i.id === nOld.id);
      const aprIdx = ordered.findIndex((i) => i.id === apr.id);
      expect(aprIdx).toBeLessThan(firstNoticeIdx);
      expect(firstNoticeIdx).toBeLessThan(oldNoticeIdx);
    } finally {
      store.close();
    }
  });

  it("sweeps legacy sealed-thread notices, duplicate breakers, fragments, and stale ask_directive on v17 migration while preserving live items", () => {
    const dir = makeTempDir("pf-att-v17-");
    const dbPath = path.join(dir, "ledger.db");
    const db = new DatabaseSync(dbPath);
    applyLedgerMigrations(db);

    const t1 = "thr_01AB52BEZB9A16P7QG3B53CPF1";
    const t2 = "thr_01AB52BEZB9A16P7QG3B53CPF2";
    const tOpen = "thr_01AB52BEZB9A16P7QG3B53CPF3";
    const now1 = "2027-01-01T10:00:00.000Z";
    const now2 = "2027-01-01T11:00:00.000Z";
    const now3 = "2027-01-01T12:00:00.000Z";

    const insertThread = db.prepare(
      `INSERT INTO threads (id, parent_id, root_ancestor_id, depth, fork_ref, title, goal, role, status, host, wiki_commit, wiki_paths_json, involvement, log_path, created_at, updated_at, sealed_at)
       VALUES (?, NULL, ?, 1, 'ref', 'T', 'G', 'worker', ?, 'local', 'abc', '[]', 'hands-off', 'log.jsonl', ?, ?, ?)`,
    );
    insertThread.run(t1, t1, "landed", now1, now1, now1);
    insertThread.run(t2, t2, "discarded", now1, now1, now1);
    insertThread.run(tOpen, tOpen, "active", now1, now1, null);

    // Legacy inbox_items pointing to sealed t1 via payload.meta.threadId.
    db.prepare(
      `INSERT INTO inbox_items (id, source_kind, source_id, source_version, owner_id, priority, wake_tier, title, body, payload_json, status, created_at, updated_at)
       VALUES (?, 'breaker', 'brk_old', '1', 'main', 10, 'urgent', 'Circuit breaker halted: Old', 'done', ?, 'queued', ?, ?)`,
    ).run("inb_old_brk_1", JSON.stringify({ meta: { threadId: t1 } }), now1, now1);
    db.prepare(
      `INSERT INTO inbox_items (id, source_kind, source_id, source_version, owner_id, priority, wake_tier, title, body, payload_json, status, created_at, updated_at)
       VALUES (?, 'breaker', 'brk_old2', '1', 'main', 10, 'urgent', 'Circuit breaker halted: Old', 'done', ?, 'queued', ?, ?)`,
    ).run("inb_old_brk_2", JSON.stringify({ meta: { threadId: t1 } }), now1, now1);

    const insertAtt = db.prepare(
      `INSERT INTO attention_items (id, kind, source, thread_key, thread_id, title, body, blocking, urgent, status, legacy_ref, anchor_entry_seq, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, 'open', ?, ?, ?, ?)`,
    );
    insertAtt.run(
      "att_01DIRECTSEALED000000000001",
      "notice",
      "reconciler",
      t1,
      t1,
      "Stalled t1",
      0,
      1,
      "brk:1",
      null,
      now1,
      now1,
    );
    insertAtt.run(
      "att_01LEGACYINB000000000000002",
      "notice",
      "breaker",
      "main",
      null,
      "Circuit breaker halted: Old",
      0,
      1,
      "inb_old_brk_1",
      null,
      now1,
      now1,
    );
    insertAtt.run(
      "att_01HOPCAP000000000000000003",
      "notice",
      "reconciler",
      "main",
      null,
      `Reconciler budget/hop cap reached: thread_failed:${t2}`,
      0,
      1,
      "brk:hop",
      null,
      now1,
      now1,
    );
    insertAtt.run(
      "att_01DUPBRKA00000000000000004",
      "notice",
      "breaker",
      "main",
      null,
      "Circuit breaker halted: Same",
      0,
      1,
      "inb_dup_a",
      null,
      now1,
      now1,
    );
    insertAtt.run(
      "att_01DUPBRKB00000000000000005",
      "notice",
      "breaker",
      "main",
      null,
      "Circuit breaker halted: Same",
      0,
      1,
      "inb_dup_b",
      null,
      now2,
      now2,
    );
    insertAtt.run(
      "att_01FRAG10000000000000000006",
      "decision",
      "auto_detect",
      "main",
      null,
      "work).",
      0,
      0,
      null,
      null,
      now1,
      now1,
    );
    insertAtt.run(
      "att_01FRAG20000000000000000007",
      "decision",
      "auto_detect",
      "main",
      null,
      "md`) to require that matrix...",
      0,
      0,
      null,
      null,
      now1,
      now1,
    );
    insertAtt.run(
      "att_01NONQ00000000000000000008",
      "decision",
      "auto_detect",
      "main",
      null,
      "The worker is still running in the background.",
      0,
      0,
      null,
      null,
      now1,
      now1,
    );
    // Regular non-Discuss human reply at seq=2 answers att_01OLDASK (seq=1).
    db.prepare(
      `INSERT INTO ledger_entries (seq, id, kind, actor, created_at, refs_json, payload_json)
       VALUES (?, ?, 'message', ?, ?, '[]', ?)`,
    ).run(
      2,
      "ent_01HUMANREPLY00000000000002",
      "human",
      now2,
      JSON.stringify({ kind: "message", role: "human", text: "Go with option B" }),
    );
    insertAtt.run(
      "att_01OLDASK000000000000000009",
      "decision",
      "ask_directive",
      "main",
      null,
      "Old question?",
      0,
      0,
      null,
      1,
      now1,
      now1,
    );
    insertAtt.run(
      "att_01NEWASK000000000000000010",
      "decision",
      "ask_directive",
      "main",
      null,
      "Latest live question?",
      0,
      0,
      null,
      5,
      now3,
      now3,
    );
    insertAtt.run(
      "att_01AUTOFAIL0000000000000011",
      "notice",
      "automation",
      "main",
      null,
      "Automation 'watcher' failed",
      0,
      1,
      null,
      null,
      now2,
      now2,
    );
    insertAtt.run(
      "att_01APPROVAL0000000000000012",
      "approval",
      "provider",
      "main",
      null,
      "Approve prod?",
      1,
      1,
      null,
      null,
      now2,
      now2,
    );
    insertAtt.run(
      "att_01SECRET000000000000000013",
      "secret",
      "secrets",
      "main",
      null,
      "Provide key",
      0,
      1,
      null,
      null,
      now2,
      now2,
    );
    insertAtt.run(
      "att_01ACTIVENOTICE000000000014",
      "notice",
      "reconciler",
      tOpen,
      tOpen,
      "Active worker stalled",
      0,
      1,
      null,
      null,
      now2,
      now2,
    );
    // Second active worker with identical breaker title MUST NOT be collapsed.
    const tOpen2 = "thr_01AB52BEZB9A16P7QG3B53CPF4";
    insertThread.run(tOpen2, tOpen2, "active", now1, now1, null);
    insertAtt.run(
      "att_01ACTIVENOTICE000000000015",
      "notice",
      "reconciler",
      tOpen2,
      tOpen2,
      "Active worker stalled",
      0,
      1,
      null,
      null,
      now2,
      now2,
    );
    // Sibling ask_directive sharing the latest anchor_entry_seq MUST stay open.
    insertAtt.run(
      "att_01NEWASK000000000000000016",
      "decision",
      "ask_directive",
      "main",
      null,
      "Sibling latest question?",
      0,
      0,
      null,
      5,
      now3,
      now3,
    );
    // Valid truncated long auto_detect question ending in `…?` MUST survive sweep.
    insertAtt.run(
      "att_01LONGQ0000000000000000017",
      "decision",
      "auto_detect",
      "main",
      null,
      "Should we ship the updated onboarding wizard, migration banner, mobile wiki folder tree, and desktop theme switcher…?",
      0,
      0,
      null,
      null,
      now3,
      now3,
    );

    // Re-run migration v17.
    db.prepare("DELETE FROM schema_migrations WHERE version = 17").run();
    applyLedgerMigrations(db);
    // Re-run a second time to verify idempotency.
    db.prepare("DELETE FROM schema_migrations WHERE version = 17").run();
    applyLedgerMigrations(db);

    const openIds = (
      db
        .prepare("SELECT id FROM attention_items WHERE status = 'open' ORDER BY id ASC")
        .all() as Array<{
        id: string;
      }>
    ).map((r) => r.id);

    expect(openIds).toEqual([
      "att_01ACTIVENOTICE000000000014",
      "att_01ACTIVENOTICE000000000015",
      "att_01APPROVAL0000000000000012",
      "att_01AUTOFAIL0000000000000011",
      "att_01DUPBRKB00000000000000005",
      "att_01LONGQ0000000000000000017",
      "att_01NEWASK000000000000000010",
      "att_01NEWASK000000000000000016",
      "att_01SECRET000000000000000013",
    ]);

    const expiredDirect = db
      .prepare("SELECT status, resolution_json FROM attention_items WHERE id = ?")
      .get("att_01DIRECTSEALED000000000001") as { status: string; resolution_json: string };
    expect(expiredDirect.status).toBe("expired");
    expect(JSON.parse(expiredDirect.resolution_json)).toMatchObject({
      actor: "system",
      method: "thread_sealed_cleanup",
    });

    db.close();
  });

  it("preserves unanswered ask_directive across Discuss/scheduled follow-ups on startup recovery sweep while expiring human-answered ones", () => {
    const dir = makeTempDir("pf-att-sweep-recover-");
    const store = openDataStore(dir);
    try {
      // seq 1: earlier assistant message anchoring answeredAsk
      const oldAssistant = store.ledger.appendEntry({
        kind: "message",
        role: "assistant",
        actor: "assistant",
        text: "Answered before restart?",
      });
      const answeredAsk = store.ledger.createAttentionItem({
        kind: "decision",
        source: "ask_directive",
        threadId: "main",
        anchorEntrySeq: oldAssistant.seq,
        title: "Answered before restart?",
        blocking: false,
        urgent: false,
      }).item;

      // seq 2: regular non-Discuss human reply
      store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "human",
        text: "Yes, ship it",
      });

      // seq 3: unanswered Main ask_directive after the regular human reply
      const unansweredAssistant = store.ledger.appendEntry({
        kind: "message",
        role: "assistant",
        actor: "assistant",
        text: "Keep me open across Discuss and scheduled?",
      });
      const unansweredAsk = store.ledger.createAttentionItem({
        kind: "decision",
        source: "ask_directive",
        threadId: "main",
        anchorEntrySeq: unansweredAssistant.seq,
        title: "Keep me open across Discuss and scheduled?",
        blocking: false,
        urgent: false,
      }).item;

      // Subsequent Discuss human reply + scheduled turn + newer ask_directive (NO regular human reply!)
      store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "human",
        text: "Discussing a different card",
        replyToAttentionId: unansweredAsk.id,
      });
      store.ledger.appendEntry({
        kind: "message",
        role: "human",
        actor: "scheduled",
        text: "Scheduled check-in",
      });
      const followupAssistant = store.ledger.appendEntry({
        kind: "message",
        role: "assistant",
        actor: "assistant",
        text: "Follow-up from scheduled turn?",
      });
      const newerFollowupAsk = store.ledger.createAttentionItem({
        kind: "decision",
        source: "ask_directive",
        threadId: "main",
        anchorEntrySeq: followupAssistant.seq,
        title: "Follow-up from scheduled turn?",
        blocking: false,
        urgent: false,
      }).item;

      const expiredCount = store.ledger.sweepStaleAttentionItems();
      expect(expiredCount).toBe(1);
      expect(store.ledger.getAttentionItem(answeredAsk.id)?.status).toBe("expired");
      expect(store.ledger.getAttentionItem(answeredAsk.id)?.resolution).toMatchObject({
        actor: "system",
        method: "superseded_by_human_reply",
      });
      expect(store.ledger.getAttentionItem(unansweredAsk.id)?.status).toBe("open");
      expect(store.ledger.getAttentionItem(newerFollowupAsk.id)?.status).toBe("open");
    } finally {
      store.close();
    }
  });

  it("preserves replyToAttentionId across queued Main drain and skips superseding on Discuss/scheduled ::ask turns", async () => {
    const dir = makeTempDir("pf-att-queue-discuss-");
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("fake", async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield {
          kind: "turn_completed",
          status: "completed",
          finalText: 'Follow-up note.\n::ask{title="Follow-up from reply?"}',
        };
      }),
    );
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
    const extensions = new ExtensionHost({ runtime, mcp, dataDir: dir });
    try {
      await extensions.register(createTasksExtension());
      await extensions.startServices();
      const tasks = tasksStoreFor(runtime)!;

      const existingAsk = runtime.createAttention({
        kind: "decision",
        source: "ask_directive",
        threadId: "main",
        anchorEntrySeq: 1,
        title: "Unrelated open Main question?",
        blocking: false,
        urgent: false,
      }).item;

      // Queued Discuss reply preserves replyToAttentionId through SQLite and drain.
      const enqueued = tasks.enqueueMessage("main", {
        text: "Clarifying this card",
        replyToAttentionId: existingAsk.id,
        held: true,
      });
      expect(enqueued.item.replyToAttentionId).toBe(existingAsk.id);
      const sent = await tasks.sendQueuedMessageNow(enqueued.item.id);
      expect(sent?.dispatched).toBe(true);
      await new Promise((r) => setTimeout(r, 30));

      // Neither the queued Discuss human entry NOR the assistant ::ask follow-up superseded existingAsk.
      expect(store.ledger.getAttentionItem(existingAsk.id)?.status).toBe("open");

      // Scheduled turn emitting ::ask also must NOT supersede existingAsk.
      await runtime.sendMainMessage("Scheduled check-in", { actor: "scheduled" });
      expect(store.ledger.getAttentionItem(existingAsk.id)?.status).toBe("open");

      // Normal human turn emitting ::ask DOES supersede strictly older chat decisions.
      await runtime.sendMainMessage("Fresh human prompt");
      expect(store.ledger.getAttentionItem(existingAsk.id)?.status).toBe("expired");
    } finally {
      await extensions.stopAll();
      store.close();
    }
  });

  it("skips late async auto_detect insertion after a non-Discuss human reply arrived", async () => {
    const http = await import("node:http");
    let releaseClassifier!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const gate = new Promise<void>((r) => {
      releaseClassifier = r;
    });
    let hitCount = 0;
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const isBackstop = raw.includes("needs_attention");
      if (isBackstop) {
        hitCount++;
        if (hitCount === 1) markStarted();
        await gate;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: "jev-1.14",
          answers: isBackstop
            ? {
                needs_attention: { type: "noul", noul: 0.95 },
                is_urgent: { type: "noul", noul: 0.1 },
              }
            : {},
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;

    const dir = makeTempDir("pf-att-late-autodetect-");
    const { SettingsStore } = await import("../src/settings.js");
    const settings = new SettingsStore(dir);
    settings.update({
      extensions: {
        triage: {
          enabled: true,
          mode: "tag_only",
          protocol: "systemone",
          endpoint: `http://127.0.0.1:${port}/v1/systemone`,
          model: "jev-1.14",
        },
      },
    });
    const store = openDataStore(dir);
    const wiki = new GitWikiStore(path.join(dir, "wiki"));
    const providers = new ProviderRegistry();
    providers.register(
      new MockProviderAdapter("fake", async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield {
          kind: "turn_completed",
          status: "completed",
          finalText: "Should we deploy pitchfork.work after this check passes?",
        };
      }),
    );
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
      await extensions.register(createTriageExtension());
      await extensions.startServices();

      await runtime.sendMainMessage("First message");
      await Promise.race([
        started,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("classifier never called")), 1500),
        ),
      ]);
      expect(hitCount).toBeGreaterThanOrEqual(1);

      // Human replies BEFORE the async classifier finishes!
      runtime.appendMainHumanEntry("Already moved on, ship it tomorrow.");
      releaseClassifier();
      await new Promise((r) => setTimeout(r, 100));

      const lateAuto = store.ledger
        .listAttentionItems({ status: "all" })
        .filter((i) => i.source === "auto_detect");
      expect(lateAuto).toHaveLength(0);
    } finally {
      releaseClassifier();
      await extensions.stopAll();
      server.close();
      store.close();
    }
  });
});
