import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import composerSrc from "../src/components/Composer.tsx?raw";
import { AttachmentStrip, LandedRow } from "../src/components/Transcript";
import transcriptSrc from "../src/components/Transcript.tsx?raw";
import { FkdClient } from "../src/lib/api";
import { buildMainTimeline } from "../src/lib/timeline";
import type { RawRequest, RawResponse, Transport } from "../src/lib/transport";
import type { LedgerEntry } from "../src/lib/types";
import shellCss from "../src/styles/shell.css?raw";
import themeCss from "../src/styles/theme.css?raw";
import libraryTabSrc from "../src/tabs/LibraryTab.tsx?raw";

function extractRule(css: string, selector: string): string {
  const idx = css.indexOf(`${selector} {`);
  expect(idx, `missing selector ${selector}`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf("}", idx);
  return css.slice(idx, end + 1);
}

describe("balanced contrast tokens and zero colored left-border stripes", () => {
  it("lifts dark user bubble, Main prose, earned need cards, and activity strips", () => {
    expect(themeCss).toContain("--pf-user-bubble-bg: #2a2e38;");
    expect(themeCss).toContain("--pf-user-bubble-border: rgba(255, 255, 255, 0.16);");
    expect(themeCss).toContain("--pf-user-bubble-ink: #f6f8fb;");
    expect(themeCss).toContain("--pf-prose-ink: #eff1f6;");
    expect(themeCss).toContain("--surf-need: rgba(255, 255, 255, 0.06);");
    expect(themeCss).toContain("--surf-need-border: rgba(255, 255, 255, 0.12);");
    expect(themeCss).toContain("--pf-strip-bg: rgba(255, 255, 255, 0.038);");
    expect(themeCss).toContain("--pf-strip-border: rgba(255, 255, 255, 0.08);");
    expect(themeCss).toContain("--border-hairline: rgba(255, 255, 255, 0.13);");
    expect(themeCss).toContain("--border-seam: rgba(255, 255, 255, 0.12);");

    const userBubbleRule = extractRule(shellCss, ".pf-user-bubble");
    expect(userBubbleRule).toContain("border: 1px solid var(--pf-user-bubble-border);");
    expect(userBubbleRule).toContain("background: var(--pf-user-bubble-bg);");
    expect(userBubbleRule).toContain("color: var(--pf-user-bubble-ink);");

    const proseRule = extractRule(shellCss, ".pf-prose");
    expect(proseRule).toContain("color: var(--pf-prose-ink, var(--foreground));");

    const needRule = extractRule(shellCss, ".pf-need-card");
    expect(needRule).toContain("border: 1px solid var(--surf-need-border);");
    expect(needRule).toContain("background: var(--surf-need);");
    expect(needRule).toContain("box-shadow: var(--surf-need-shadow);");
    expect(needRule).not.toContain("border-left");

    const stripRule = extractRule(shellCss, ".pf-activity-strip");
    expect(stripRule).toContain("border: 0;");
    expect(stripRule).toContain("background: transparent;");
    expect(stripRule).toContain("border-radius: 6px;");
    expect(stripRule).toContain("padding: 2.5px 8px;");
    expect(stripRule).not.toContain("border-left");
    expect(shellCss).not.toContain('.pf-activity-strip[data-worker-status="ready_to_land"]');
    expect(shellCss).not.toContain('.pf-activity-strip[data-expanded="true"]');

    expect(transcriptSrc).not.toContain("border-l-2");
    expect(transcriptSrc).not.toContain("border-l-[3px]");
    expect(libraryTabSrc).not.toContain("border-l-");
  });
});

describe("compact 1-line expandable activity strips", () => {
  it("collapses LandedRow summary by default and keeps Open inline on the same flex row", () => {
    const html = renderToStaticMarkup(
      createElement(LandedRow, {
        item: {
          type: "land",
          key: "e-42",
          seq: 42,
          at: "2026-12-27T20:10:00.000Z",
          threadId: "thr_polish",
          title: "Desktop visual contrast polish",
          summary: "Detailed multi-line worker summary that should stay hidden until clicked.",
        },
        timeText: "8:10 PM",
        isPulsing: false,
      }),
    );

    expect(html).toContain('data-activity-strip="land"');
    expect(html).toContain("pf-activity-strip");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Landed");
    expect(html).toContain("Desktop visual contrast polish");
    expect(html).toContain("8:10 PM");
    expect(html).toContain("Open in Tab");
    expect(html).toContain("data-open-worker-tab");
    expect(html).not.toContain(
      "Detailed multi-line worker summary that should stay hidden until clicked.",
    );

    // Ensure Open in Tab lives inside the exact same flex row as the title and time.
    const rowStart = html.indexOf('class="flex items-center gap-2 text-xs"');
    expect(rowStart).toBeGreaterThan(-1);
    const openIdx = html.indexOf("data-open-worker-tab", rowStart);
    const titleIdx = html.indexOf("Desktop visual contrast polish", rowStart);
    const timeIdx = html.indexOf("8:10 PM", rowStart);
    expect(titleIdx).toBeGreaterThan(rowStart);
    expect(timeIdx).toBeGreaterThan(titleIdx);
    expect(openIdx).toBeGreaterThan(timeIdx);
  });

  it("uses pf-activity-strip and stopPropagation on Open across Branch, Worker, Landed, Discarded, and Wiki", () => {
    expect(transcriptSrc).toContain('data-activity-strip="branch"');
    expect(transcriptSrc).toContain('data-activity-strip="worker"');
    expect(transcriptSrc).toContain('data-activity-strip="land"');
    expect(transcriptSrc).toContain('data-activity-strip="discard"');
    expect(transcriptSrc).toContain('data-activity-strip="wiki"');
    expect(transcriptSrc).toContain("e.stopPropagation();");
  });
});

describe("user image attachments & authenticated blob cache", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("propagates attachmentBlobs from human ledger entries onto timeline user items", () => {
    const ledger: LedgerEntry[] = [
      {
        seq: 1,
        id: "ent_1",
        actor: "human",
        createdAt: "2026-12-27T20:00:00.000Z",
        refs: [],
        kind: "message",
        role: "human",
        text: "Check these screenshots",
        attachmentBlobs: ["sha256:abc123", "sha256:def456"],
      },
    ];
    const items = buildMainTimeline({ ledger, threads: {} });
    const userItem = items.find((i) => i.type === "user");
    expect(userItem?.type).toBe("user");
    if (userItem?.type === "user") {
      expect(userItem.attachmentBlobs).toEqual(["sha256:abc123", "sha256:def456"]);
    }
  });

  it("renders loading skeletons for AttachmentStrip and wires createPortal Escape lightbox", () => {
    const html = renderToStaticMarkup(
      createElement(AttachmentStrip, {
        hashes: ["sha256:deadbeef0123456789"],
        alignment: "end",
      }),
    );

    expect(html).toContain("data-attachment-strip");
    expect(html).toContain("data-attachment-loading");
    expect(transcriptSrc).toContain("<AttachmentStrip hashes={item.attachmentBlobs}");
    expect(transcriptSrc).toContain("createPortal(");
    expect(transcriptSrc).toContain('e.key === "Escape"');
    expect(transcriptSrc).toContain("pf-lightbox-backdrop");
    expect(transcriptSrc).toContain("max-h-48 max-w-[260px]");
  });

  it("fetches blobs with Bearer auth, decodes binary base64, sniffs PNG, and caches object URLs", async () => {
    const calls: RawRequest[] = [];
    // Minimal 8-byte PNG header in base64: iVBORw0KGgo=
    const pngHeaderBase64 = "iVBORw0KGgo=";
    const transport: Transport = {
      async request(req: RawRequest): Promise<RawResponse> {
        calls.push(req);
        return {
          status: 200,
          contentType: "application/octet-stream",
          body: "",
          bodyBase64: pngHeaderBase64,
        };
      },
    };

    const created: Blob[] = [];
    const revoked: string[] = [];
    vi.stubGlobal("URL", {
      createObjectURL(blob: Blob) {
        created.push(blob);
        return `blob:mock-${created.length}`;
      },
      revokeObjectURL(url: string) {
        revoked.push(url);
      },
    });

    const client = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      token: "tok_secret",
      transport,
    });

    const [a, b] = await Promise.all([
      client.fetchBlobObjectUrl("sha256:png1"),
      client.fetchBlobObjectUrl("sha256:png1"),
    ]);
    const c = await client.fetchBlobObjectUrl("sha256:png1");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:4790/api/v1/blobs/sha256%3Apng1");
    expect(calls[0]?.responseType).toBe("binary");
    expect(calls[0]?.headers).toContainEqual(["Authorization", "Bearer tok_secret"]);
    expect(a).toEqual({ url: "blob:mock-1", contentType: "image/png" });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(created).toHaveLength(1);
    expect(created[0]?.type).toBe("image/png");

    client.clearBlobCache();
    expect(revoked).toEqual(["blob:mock-1"]);
  });
});

describe("Composer Send button stays clickable while streaming", () => {
  it("renders unified SendSplitButton for both Main and Branch with Save draft", () => {
    const start = composerSrc.indexOf("<SendSplitButton");
    expect(start).toBeGreaterThan(0);
    const tail = composerSrc.slice(start);
    expect(tail).toContain("isStreaming={isStreaming}");
    expect(tail).toContain("canSend={canSend}");
    expect(tail).toContain("dictating={dictating}");
    expect(tail).toContain("allowQueue={!branchId}");
    expect(tail).toContain("onSend={(mode) => void handleSubmit(mode)}");
    expect(tail).toContain("onSaveDraft={handleSaveDraft}");
    expect(tail).toContain("onStop={handleInterrupt}");
  });
});
