import { describe, expect, it } from "vitest";
import { FkdClient, formatReviewMessage } from "../src/lib/api";
import { createDemoBackend } from "../src/lib/demo";
import {
  collectionTime,
  plainTruncate,
  stripInlineMarkdown,
  stripMarkdownExcerpt,
  truncate,
} from "../src/lib/format";
import type { RawRequest, Transport } from "../src/lib/transport";
import { normalizeRequest } from "../src/lib/types";

describe("FkdClient and DemoBackend", () => {
  it("hydrates snapshot, pages, designs, tasks, topics, and reviews end-to-end", async () => {
    const demo = createDemoBackend();
    const client = new FkdClient({ baseUrl: "http://demo.fkd", transport: demo.transport });

    const health = await client.health();
    expect(health.ok).toBe(true);
    expect(health.latestSeq).toBeGreaterThan(19000);

    const snapshot = await client.snapshot();
    expect(snapshot.ledger.entries.length).toBeGreaterThan(5);
    expect(snapshot.threads.length).toBeGreaterThan(2);

    const pages = await client.listPages();
    expect(pages.length).toBeGreaterThan(0);

    const designs = await client.listDesigns();
    expect(designs.length).toBeGreaterThan(0);

    const queueState = await client.tasksAction("queue_state", { ownerId: "main" });
    expect(queueState.ok).toBe(true);

    const topics = await client.topics();
    expect(topics.length).toBeGreaterThan(0);

    const sent = await client.sendReview(
      [
        {
          id: "d1",
          artifactKind: "page",
          artifactId: "pg_desktop_spec",
          artifactTitle: "Desktop Workbench Spec",
          quote: "38px unified overlay titlebar",
          body: "Confirm tooltip delay",
        },
        {
          id: "d2",
          artifactKind: "design",
          artifactId: "dsn_workbench_v2",
          artifactTitle: "Desktop Shell Studies",
          screenId: "scr-main",
          pin: 2,
          anchor: { x: 0.5, y: 0.5 },
          body: "Tighten card padding",
        },
      ],
      "main",
    );
    expect(sent.via).toBe("reviews");
    expect(sent.sentDraftIds).toEqual(["d1", "d2"]);

    const transcript = await client.transcribe(new Uint8Array([1, 2, 3, 4]), "audio/webm");
    expect(transcript.length).toBeGreaterThan(5);

    const rawSettings = await client.settingsRaw();
    expect(rawSettings.filePath).toContain("settings.json");
    expect(rawSettings.raw).toContain("triage");

    const triageTest = await client.testTriage({
      provider: "openrouter",
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      model: "openai/gpt-4.1-nano",
      apiKeyEnv: "OPENROUTER_API_KEY",
    });
    expect(triageTest.ok).toBe(true);
  });

  it("enforces security and wire contracts (Bearer header on screenHtml, toggle_pause, raw audio bytes)", async () => {
    const requests: RawRequest[] = [];
    const transport: Transport = {
      async request(req) {
        requests.push(req);
        if (req.url.includes("/api/v1/designs/screenHtml")) {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ html: "<html><body>ok</body></html>" }),
          };
        }
        if (req.url.includes("/ext/tasks/actions/toggle_pause")) {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ok: true }),
          };
        }
        if (req.url.includes("/api/v1/audio/transcribe")) {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ text: "hello" }),
          };
        }
        if (req.url.includes("/api/v1/reviews/send")) {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ok: true,
              sentCount: 1,
              sentCommentIds: ["c1"],
            }),
          };
        }
        return { status: 200, contentType: "application/json", body: "{}" };
      },
    };

    const client = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      token: "secret-token-123",
      transport,
    });

    // 1. screenHtml uses POST /api/v1/designs/screenHtml with Bearer header and NEVER leaks token in URL
    const html = await client.screenHtml("dsn_1", "scr_1", "abc1234");
    expect(html).toContain("ok");
    const screenReq = requests[0];
    expect(screenReq?.method).toBe("POST");
    expect(screenReq?.url).toContain("/api/v1/designs/screenHtml");
    expect(screenReq?.url).not.toContain("secret-token-123");
    expect(JSON.parse(String(screenReq?.body))).toEqual({
      designId: "dsn_1",
      screenId: "scr_1",
      rev: "abc1234",
    });
    expect(screenReq?.headers).toContainEqual(["Authorization", "Bearer secret-token-123"]);

    // 2. setQueuePaused invokes toggle_pause with ownerId + paused
    await client.setQueuePaused(true);
    const pauseReq = requests[1];
    expect(pauseReq?.url).toContain("/api/v1/ext/tasks/actions/toggle_pause");
    expect(JSON.parse(String(pauseReq?.body))).toEqual({ ownerId: "main", paused: true });

    // 3. transcribe sends binary Uint8Array bytes, not JSON envelope
    const audioBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]);
    const text = await client.transcribe(audioBytes, "audio/webm");
    expect(text).toBe("hello");
    const audioReq = requests[2];
    expect(audioReq?.body).toBeInstanceOf(Uint8Array);
    expect(Array.from(audioReq?.body as Uint8Array)).toEqual([0x1a, 0x45, 0xdf, 0xa3]);

    // 4. sendReview ONLY returns sentDraftIds explicitly confirmed in sentCommentIds
    const partial = await client.sendReview(
      [
        {
          id: "d1",
          commentId: "c1",
          artifactKind: "page",
          artifactId: "pg_1",
          artifactTitle: "Spec",
          body: "Note 1",
        },
        {
          id: "d2",
          commentId: "c2",
          artifactKind: "page",
          artifactId: "pg_1",
          artifactTitle: "Spec",
          body: "Note 2",
        },
      ],
      "main",
    );
    expect(partial.sentDraftIds).toEqual(["d1"]);
  });

  it("routes provider user_question vs approval accurately via normalizeRequest", () => {
    const providerQ = normalizeRequest({
      source: "provider",
      request: {
        kind: "user_question",
        question: "Which databases should we migrate?",
        multiSelect: true,
        options: [
          { id: "pg", label: "PostgreSQL", description: "Primary store" },
          { id: "redis", label: "Redis" },
        ],
      },
    });
    expect(providerQ.kind).toBe("question");
    if (providerQ.kind === "question") {
      expect(providerQ.multiSelect).toBe(true);
      expect(providerQ.options.map((o) => o.id)).toEqual(["pg", "redis"]);
    }

    const toolApproval = normalizeRequest({
      source: "provider",
      request: {
        kind: "approval",
        title: "Run shell command",
        subject: "pnpm test",
        tool: "bash",
        input: { command: "pnpm test" },
      },
    });
    expect(toolApproval.kind).toBe("approval");
    if (toolApproval.kind === "approval") {
      expect(toolApproval.title).toBe("Run shell command");
      expect(toolApproval.subject).toBe("pnpm test");
    }
  });

  it("formats fallback review messages cleanly", () => {
    const msg = formatReviewMessage([
      {
        id: "d1",
        artifactKind: "page",
        artifactId: "pg_1",
        artifactTitle: "Spec",
        quote: "tight geometry",
        body: "Keep 4-6px radii",
      },
    ]);
    expect(msg).toContain("Review notes (1):");
    expect(msg).toContain("Page pg_1 · Spec");
    expect(msg).toContain("Keep 4-6px radii");
  });

  it("strips inline markdown backticks and truncates on word boundaries", () => {
    expect(stripInlineMarkdown("Landed `frame-physics-worker` **cleanly**")).toBe(
      "Landed frame-physics-worker cleanly",
    );
    expect(truncate("Check mounted workbench state right now", 17)).toBe("Check mounted…");
    expect(plainTruncate("Updated `frame-physics-worker` physics", 31)).toBe(
      "Updated frame-physics-worker…",
    );
  });

  it("strips blockquotes, lists, links, headings, and duplicate titles from page excerpts", () => {
    expect(
      stripMarkdownExcerpt(
        "> STATUS: COMPLETED (2026-12-28) — All Waves 1–3 shipped across febf1a7 → e667270. > - Backend + TUI: 633/633 tests across 85/85 files",
        "Pitchfork Tech Debt Assessment — 2026-12-28",
        200,
      ),
    ).toBe(
      "STATUS: COMPLETED (2026-12-28) — All Waves 1–3 shipped across febf1a7 → e667270. Backend + TUI: 633/633 tests across 85/85 files",
    );

    expect(
      stripMarkdownExcerpt(
        "> Living master index for the Job Search project. Private — do not sync to the Git-backed wiki. Last updated Dec 28, 2026. Core Pages - Target List & Resumes",
        "Job Search Hub",
        200,
      ),
    ).toBe(
      "Living master index for the Job Search project. Private — do not sync to the Git-backed wiki. Last updated Dec 28, 2026. Core Pages · Target List & Resumes",
    );

    expect(
      stripMarkdownExcerpt(
        "# Desktop Spec\n\n- [x] Ship **clean** rows\n- [ ] Check [contrast](https://example.com) and `tokens`",
        "Desktop Spec",
        200,
      ),
    ).toBe("Ship clean rows Check contrast and tokens");
  });

  it("formats collection timestamps with relative times under 7 days and short dates after", () => {
    const now = Date.UTC(2026, 11, 30, 12, 0, 0);
    expect(collectionTime(new Date(now - 20_000).toISOString(), now)).toBe("now");
    expect(collectionTime(new Date(now - 12 * 60_000).toISOString(), now)).toBe("12m");
    expect(collectionTime(new Date(now - 4 * 3_600_000).toISOString(), now)).toBe("4h");
    expect(collectionTime(new Date(now - 3 * 86_400_000).toISOString(), now)).toBe("3d");
    expect(collectionTime(new Date(now - 14 * 86_400_000).toISOString(), now)).toMatch(/Dec 16/);
  });
});
