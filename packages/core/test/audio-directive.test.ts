import {
  countAudioDirectiveOccurrences,
  listVisualDirectiveBlobs,
  parseAudioDirectiveLine,
  parseAudioDirectives,
  parseVisualDirectiveLine,
  replaceAudioDirectives,
  splitHtmlEmbedSegments,
  stripTrailingIncompleteAudioDirective,
} from "@pitchfork/core";
import { describe, expect, it } from "vitest";

const HASH_A = `sha256:${"a".repeat(64)}`;
const HASH_B = `sha256:${"b".repeat(64)}`;

describe("audio-directive", () => {
  it("parses valid ::audio directives with escapes, duration, and multi-line transcripts", () => {
    const line = `::audio{blob="${HASH_A}" title="Status \\"check\\"" caption="Recorded locally" duration="0:18" transcript="Line one.\\nLine two."}`;
    const parsed = parseAudioDirectiveLine(line);
    expect(parsed).toEqual({
      blob: HASH_A,
      title: 'Status "check"',
      caption: "Recorded locally",
      duration: "0:18",
      transcript: "Line one.\nLine two.",
    });
  });

  it("rejects malformed or invalid blob hashes (including uppercase hex)", () => {
    expect(parseAudioDirectiveLine('::audio{blob="sha256:short"}')).toBeNull();
    expect(parseAudioDirectiveLine('::audio{title="Missing blob"}')).toBeNull();
    expect(parseAudioDirectiveLine(`::audio{blob="${HASH_A}" trailing`)).toBeNull();
    expect(parseAudioDirectiveLine(`::audio{blob="${HASH_A}"} extra`)).toBeNull();
    expect(parseAudioDirectiveLine(`::audio{blob="sha256:${"g".repeat(64)}"}`)).toBeNull();
    expect(parseAudioDirectiveLine(`::audio{blob="sha256:${"A".repeat(64)}"}`)).toBeNull();
    expect(parseAudioDirectiveLine(`::audio{blob="${HASH_A.toUpperCase()}"}`)).toBeNull();
  });

  it("extracts, counts, and replaces directives while skipping fenced code blocks and inline code spans", () => {
    const md = [
      "Listen to this clip:",
      `::audio{blob="${HASH_A}" title="Summary" transcript="All green."}`,
      "",
      "```md",
      `::audio{blob="${HASH_B}" title="Inside fence"}`,
      "```",
      "",
      `Inline \`::audio{blob="${HASH_B}"}\` stays literal.`,
      "",
      `> ::audio{blob="${HASH_A}" title="Summary" transcript="All green."}`,
    ].join("\n");

    const parsed = parseAudioDirectives(md);
    // Standalone + duplicate blockquote occurrence deduplicate to 1 unique card,
    // while the raw occurrence counter reports both live occurrences (2).
    expect(parsed.audios).toHaveLength(1);
    expect(parsed.audios[0]?.title).toBe("Summary");
    expect(parsed.cleanMarkdown).toContain("Inside fence");
    expect(parsed.cleanMarkdown).toContain("stays literal.");

    expect(countAudioDirectiveOccurrences(md)).toBe(2);

    const replaced = replaceAudioDirectives(md, (d) => `[AUDIO:${d.title ?? "clip"}]`);
    expect(replaced).toContain("[AUDIO:Summary]");
    expect(replaced).toContain(`::audio{blob="${HASH_B}" title="Inside fence"}`);
    expect(replaced).toContain(`\`::audio{blob="${HASH_B}"}\``);
  });

  it("splits standalone and inline ::audio directives in splitHtmlEmbedSegments", () => {
    const md = [
      "Before audio.",
      `::audio{blob="${HASH_A}" title="Voice note" duration="0:12" transcript="Looks good."}`,
      `Inline note: ::audio{blob="${HASH_B}" title="Quick memo"} after.`,
    ].join("\n");

    const segs = splitHtmlEmbedSegments(md);
    expect(segs).toEqual([
      { kind: "markdown", text: "Before audio." },
      {
        kind: "audio",
        directive: {
          blob: HASH_A,
          title: "Voice note",
          duration: "0:12",
          transcript: "Looks good.",
        },
      },
      { kind: "markdown", text: "Inline note:" },
      {
        kind: "audio",
        directive: {
          blob: HASH_B,
          title: "Quick memo",
        },
      },
      { kind: "markdown", text: "after." },
    ]);

    const disabled = splitHtmlEmbedSegments(md, { parseAudioDirectives: false });
    expect(disabled).toEqual([{ kind: "markdown", text: md }]);
  });

  it("scans 4,000 unbalanced ::audio{ prefixes in linear time (< 50ms)", () => {
    const noClose = "::audio{".repeat(4000);
    const startA = performance.now();
    expect(parseAudioDirectives(noClose).audios).toHaveLength(0);
    expect(countAudioDirectiveOccurrences(noClose)).toBe(0);
    expect(performance.now() - startA).toBeLessThan(50);

    const singleClose = `${"::audio{".repeat(4000)}}`;
    const startB = performance.now();
    expect(parseAudioDirectives(singleClose).audios).toHaveLength(0);
    expect(countAudioDirectiveOccurrences(singleClose)).toBe(0);
    expect(performance.now() - startB).toBeLessThan(50);

    const openQuoteClose = `${"::audio{".repeat(4000)}"}`;
    const startC = performance.now();
    expect(parseAudioDirectives(openQuoteClose).audios).toHaveLength(0);
    expect(countAudioDirectiveOccurrences(openQuoteClose)).toBe(0);
    expect(performance.now() - startC).toBeLessThan(50);
  });

  it("strips trailing incomplete ::audio directives while streaming", () => {
    expect(
      stripTrailingIncompleteAudioDirective(`Done.\n::audio{blob="${HASH_A.slice(0, 12)}`),
    ).toBe("Done.");
    expect(stripTrailingIncompleteAudioDirective("Done.\n::audio")).toBe("Done.");
    expect(stripTrailingIncompleteAudioDirective("Example: `::audio{blob=`")).toBe(
      "Example: `::audio{blob=`",
    );
  });
});

describe("visual-directive motion attributes", () => {
  it("parses optional poster and loop attributes and rejects uppercase hashes", () => {
    const parsed = parseVisualDirectiveLine(
      `::visual{blob="${HASH_A}" poster="${HASH_B}" loop="false" title="Scroll clip"}`,
    );
    expect(parsed).toEqual({
      mode: "single",
      blob: HASH_A,
      poster: HASH_B,
      loop: false,
      title: "Scroll clip",
    });
    expect(listVisualDirectiveBlobs(parsed!)).toEqual([HASH_A, HASH_B]);

    const invalidPoster = parseVisualDirectiveLine(
      `::visual{blob="${HASH_A}" poster="not-a-hash" loop="true"}`,
    );
    expect(invalidPoster).toEqual({
      mode: "single",
      blob: HASH_A,
      loop: true,
    });
    expect(parseVisualDirectiveLine(`::visual{blob="sha256:${"A".repeat(64)}"}`)).toBeNull();
  });
});
