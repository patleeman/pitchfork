import { describe, expect, it } from "vitest";
import { parseAudioDirectives } from "../src/lib/audio-directive";
import { serializeComposerSegments } from "../src/lib/composer-pills";
import { splitRichEmbedSegments } from "../src/lib/embed-segments";
import { cleanAssistantStreamingText } from "../src/lib/next-directive";
import { createVisualBlobPool } from "../src/lib/visual-blobs";
import { parseVisualDirectives } from "../src/lib/visual-directive";
import {
  addVisualPin,
  buildVisualFeedbackPills,
  computeFittedMediaRect,
  formatMediaClock,
  formatPinTimestamp,
  formatVisualPinLine,
} from "../src/lib/visual-pins";

const HASH_A = `sha256:${"a".repeat(64)}`;
const HASH_B = `sha256:${"b".repeat(64)}`;

describe("audio & motion clip helpers", () => {
  it("splits ::audio directives, strips inline directives for copy, and cleans streaming text", () => {
    const md = [
      "Here is a quick voice note.",
      `::audio{blob="${HASH_A}" title="Deploy summary" duration="0:18" transcript="All services healthy."}`,
      `::visual{blob="${HASH_B}" poster="${HASH_A}" loop="false" title="Scroll clip"}`,
      "Done.",
    ].join("\n");

    const segs = splitRichEmbedSegments(md);
    expect(segs.some((s) => s.kind === "audio" && s.directive.title === "Deploy summary")).toBe(
      true,
    );
    expect(segs.some((s) => s.kind === "visual" && s.directive.poster === HASH_A)).toBe(true);
    expect(cleanAssistantStreamingText('Audio incoming\n::audio{blob="sha256:abc')).toBe(
      "Audio incoming",
    );

    const strippedCopy = parseAudioDirectives(
      parseVisualDirectives(md).cleanMarkdown,
    ).cleanMarkdown;
    expect(strippedCopy).toBe("Here is a quick voice note.\nDone.");
  });

  it("retains mimeType across sibling cards sharing one video hash and aborts on unmount", async () => {
    let nextId = 0;
    const revoked: string[] = [];
    let aborted = false;
    let loadCalls = 0;

    const pool = createVisualBlobPool({
      createObjectURL: () => `blob:media/${++nextId}`,
      revokeObjectURL: (url) => {
        revoked.push(url);
      },
    });

    // Two cards sharing the same video hash receive `{ url, mimeType: "video/webm" }`.
    const first = pool.acquire(HASH_A, async () => {
      loadCalls += 1;
      return new Blob(["webm"], { type: "video/webm" });
    });
    const second = pool.acquire(HASH_A, async () => {
      loadCalls += 1;
      return new Blob(["wrong"], { type: "image/png" });
    });
    const [metaA, metaB] = await Promise.all([first.metaPromise, second.metaPromise]);
    expect(loadCalls).toBe(1);
    expect(metaA.mimeType).toBe("video/webm");
    expect(metaB.mimeType).toBe("video/webm");
    expect(metaA.url).toBe(metaB.url);
    first.release();
    expect(revoked).toHaveLength(0);
    second.release();
    expect(revoked).toEqual([metaA.url]);

    // Releasing the last consumer before fetch settles aborts with AbortError
    // without triggering an unhandledRejection on the unused sibling urlPromise.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const pending = pool.acquire(HASH_B, (_hash, signal) => {
        return new Promise<Blob>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      });
      pending.release();
      expect(aborted).toBe(true);
      await expect(pending.metaPromise).rejects.toMatchObject({ name: "AbortError" });
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toHaveLength(0);
      expect(pool.activeCount()).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("computes exact fitted video rects for letterboxed and pillarboxed playback", () => {
    // 16:9 video inside a taller 400x400 element -> letterboxed top/bottom (400x225 centered).
    const letterboxed = computeFittedMediaRect(
      { left: 100, top: 50, width: 400, height: 400 },
      1600,
      900,
    );
    expect(letterboxed.left).toBe(100);
    expect(letterboxed.width).toBe(400);
    expect(letterboxed.height).toBeCloseTo(225, 4);
    expect(letterboxed.top).toBeCloseTo(50 + (400 - 225) / 2, 4);

    // 9:16 portrait video inside a wider 400x400 element -> pillarboxed left/right (225x400 centered).
    const pillarboxed = computeFittedMediaRect(
      { left: 0, top: 0, width: 400, height: 400 },
      900,
      1600,
    );
    expect(pillarboxed.top).toBe(0);
    expect(pillarboxed.height).toBe(400);
    expect(pillarboxed.width).toBeCloseTo(225, 4);
    expect(pillarboxed.left).toBeCloseTo((400 - 225) / 2, 4);
  });

  it("formats frame-level video pins with both coordinates and timestamp into composer pills", () => {
    expect(formatPinTimestamp(1.44)).toBe("t=1.4s");
    expect(formatPinTimestamp(-2)).toBe("t=0.0s");
    expect(formatMediaClock(65.4)).toBe("1:05");
    expect(formatMediaClock(65.4, true)).toBe("1:05.4");
    expect(formatMediaClock(Number.NaN)).toBe("0:00");

    const added = addVisualPin([], {
      blobHash: HASH_A,
      xPct: 32.1,
      yPct: 68.9,
      note: "Flicker during transition",
      timestampSec: 1.44,
    });
    expect(added.created.timestampSec).toBe(1.4);
    expect(formatVisualPinLine(added.created, "Transition clip")).toBe(
      "Pin #1 · t=1.4s: Flicker during transition (32%, 69% bottom-left, Transition clip)",
    );

    const pills = buildVisualFeedbackPills(added.pins, {
      visualTitle: "Transition clip",
      entryId: "ent_01TESTENTRY0000000000000",
      seq: 88,
    });
    const md = serializeComposerSegments([{ type: "pill", pill: { ...pills[0]!.pill, id: "p1" } }]);
    expect(md).toContain("> [#88] Pin #1 · t=1.4s: Flicker during transition");
  });
});
