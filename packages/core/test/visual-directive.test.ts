import { describe, expect, it } from "vitest";
import {
  countVisualDirectiveOccurrences,
  listVisualDirectiveBlobs,
  parseVisualDirectiveLine,
  parseVisualDirectives,
  replaceVisualDirectives,
  splitHtmlEmbedSegments,
  stripTrailingIncompleteVisualDirective,
} from "../src/index.js";

const HASH_A = `sha256:${"a".repeat(64)}`;
const HASH_B = `sha256:${"b".repeat(64)}`;
const HASH_C = `sha256:${"c".repeat(64)}`;

describe("visual-directive", () => {
  it("parses single, compare, and gallery standalone directives", () => {
    const single = parseVisualDirectiveLine(
      `::visual{blob="${HASH_A}" title="Header Check" caption="Tighter spacing"}`,
    );
    expect(single).toEqual({
      mode: "single",
      blob: HASH_A,
      title: "Header Check",
      caption: "Tighter spacing",
    });

    const compare = parseVisualDirectiveLine(
      `::visual{before="${HASH_A}" after="${HASH_B}" beforeLabel="Old" afterLabel="New" title="Theme contrast"}`,
    );
    expect(
      parseVisualDirectiveLine(
        `::visual{before="${HASH_A}" after="sha256:${"B".repeat(64)}" title="Uppercase rejected"}`,
      ),
    ).toBeNull();
    expect(compare).toEqual({
      mode: "compare",
      before: HASH_A,
      after: HASH_B,
      beforeLabel: "Old",
      afterLabel: "New",
      title: "Theme contrast",
    });

    const gallery = parseVisualDirectiveLine(
      `::visual{blobs="${HASH_A}|${HASH_B}|${HASH_C}" labels="Dark|Light|Glass" title="Theme sweep"}`,
    );
    expect(gallery).toEqual({
      mode: "gallery",
      items: [
        { blob: HASH_A, label: "Dark" },
        { blob: HASH_B, label: "Light" },
        { blob: HASH_C, label: "Glass" },
      ],
      title: "Theme sweep",
    });

    expect(listVisualDirectiveBlobs(gallery!)).toEqual([HASH_A, HASH_B, HASH_C]);
  });

  it("normalizes single-item gallery into single mode and rejects malformed hashes", () => {
    const collapsed = parseVisualDirectiveLine(
      `::visual{blobs="${HASH_A}" labels="Only" title="One"}`,
    );
    expect(collapsed).toEqual({
      mode: "single",
      blob: HASH_A,
      label: "Only",
      title: "One",
    });

    expect(parseVisualDirectiveLine('::visual{blob="sha256:not-valid"}')).toBeNull();
    expect(parseVisualDirectiveLine(`::visual{before="${HASH_A}"}`)).toBeNull();
    expect(parseVisualDirectiveLine(`::visual{blobs="${HASH_A}|bad"}`)).toBeNull();
    expect(parseVisualDirectiveLine(`::visual{blob="${HASH_A}" trailing`)).toBeNull();
    expect(parseVisualDirectiveLine(`::visual{blob="${HASH_A}" title="Unclosed`)).toBeNull();
  });

  it("handles escaped quotes, control characters, and caps gallery length", () => {
    const escaped = parseVisualDirectiveLine(
      `::visual{blob="${HASH_A}" title="Say \\"hello\\"\nworld" caption="Brace {ok}"}`,
    );
    expect(escaped?.title).toBe('Say "hello" world');
    expect(escaped?.caption).toBe("Brace {ok}");

    const many = Array.from({ length: 12 }, () => HASH_A).join("|");
    const gallery = parseVisualDirectiveLine(`::visual{blobs="${many}"}`);
    expect(gallery?.mode).toBe("gallery");
    expect(gallery?.items?.length).toBe(8);
  });

  it("ignores fenced code blocks and inline backticks", () => {
    const md = [
      "Intro paragraph.",
      `Inline \`::visual{blob="${HASH_A}"}\` stays literal.`,
      "```md",
      `::visual{blob="${HASH_B}" title="Inside fence"}`,
      "```",
      `::visual{blob="${HASH_C}" title="Real proof"}`,
      "Outro paragraph.",
    ].join("\n");

    const parsed = parseVisualDirectives(md);
    expect(parsed.visuals).toEqual([{ mode: "single", blob: HASH_C, title: "Real proof" }]);
    expect(parsed.cleanMarkdown).toContain(`\`::visual{blob="${HASH_A}"}\``);
    expect(parsed.cleanMarkdown).toContain(`::visual{blob="${HASH_B}" title="Inside fence"}`);
    expect(parsed.cleanMarkdown).not.toContain(`title="Real proof"`);

    const replaced = replaceVisualDirectives(md, (d) => `[Visual: ${d.title ?? "Proof"}]`);
    expect(replaced).toContain("[Visual: Real proof]");
    expect(replaced).toContain(`title="Inside fence"`);
    expect(replaced).toContain(`\`::visual{blob="${HASH_A}"}\``);
  });

  it("splits standalone ::visual directives in splitHtmlEmbedSegments", () => {
    const md = [
      "Here is the update:",
      `::visual{before="${HASH_A}" after="${HASH_B}" title="Before and After"}`,
      "Let me know what you think.",
    ].join("\n");

    const segs = splitHtmlEmbedSegments(md);
    expect(segs).toHaveLength(3);
    expect(segs[0]).toEqual({ kind: "markdown", text: "Here is the update:" });
    expect(segs[1]).toEqual({
      kind: "visual",
      directive: {
        mode: "compare",
        before: HASH_A,
        after: HASH_B,
        title: "Before and After",
      },
    });
    expect(segs[2]).toEqual({ kind: "markdown", text: "Let me know what you think." });
  });

  it("strips incomplete trailing ::visual directives during streaming", () => {
    expect(stripTrailingIncompleteVisualDirective('Done.\n::visual{blob="sha256:abc')).toBe(
      "Done.",
    );
    expect(stripTrailingIncompleteVisualDirective("Done.\n::visual")).toBe("Done.");
    expect(stripTrailingIncompleteVisualDirective(`\`\`\`md\n::visual{blob="sha256:abc`)).toBe(
      `\`\`\`md\n::visual{blob="sha256:abc`,
    );
    expect(stripTrailingIncompleteVisualDirective('Done.\n`::visual{blob="sha256:abc')).toBe(
      'Done.\n`::visual{blob="sha256:abc',
    );
  });

  it("ignores list-nested fences, blockquote-nested fences, and multiline inline code spans", () => {
    const nested = [
      "- Example in a list:",
      "    ```md",
      `::visual{blob="${HASH_A}" title="List fenced"}`,
      "    ```",
      "> Quoted fence:",
      "> ```md",
      `> > \`\`\``,
      `> ::visual{blob="${HASH_B}" title="Quoted fenced"}`,
      "> ```",
      "Use ``multiline",
      `::visual{blob="${HASH_A}" title="Inline multiline"}`,
      "`` carefully.",
      `::visual{blob="${HASH_C}" title="Live proof"}`,
      `::visual{blob="${HASH_C}" title="Second live proof"}`,
      `::visual{blob="${HASH_C}" title="Live proof"}`,
    ].join("\n");

    const parsed = parseVisualDirectives(nested);
    expect(parsed.visuals.map((v) => v.title)).toEqual(["Live proof", "Second live proof"]);
    // Occurrence counter includes duplicate live directives (3) while excluding fenced/code examples.
    expect(countVisualDirectiveOccurrences(nested)).toBe(3);

    const segs = splitHtmlEmbedSegments(nested);
    const visualSegs = segs.filter((s) => s.kind === "visual");
    expect(visualSegs).toHaveLength(3);
    expect(visualSegs.map((s) => s.directive.title)).toEqual([
      "Live proof",
      "Second live proof",
      "Live proof",
    ]);

    const streamingListFence = ["- Item:", "    ```md", '::visual{blob="sha256:abc'].join("\n");
    expect(stripTrailingIncompleteVisualDirective(streamingListFence)).toBe(streamingListFence);

    const streamingQuotedFence = ["> Quoted:", "> > ```md", '> > ::visual{blob="sha256:abc'].join(
      "\n",
    );
    expect(stripTrailingIncompleteVisualDirective(streamingQuotedFence)).toBe(streamingQuotedFence);

    const streamingMultilineCode = ["Syntax ``", '::visual{blob="sha256:abc'].join("\n");
    expect(stripTrailingIncompleteVisualDirective(streamingMultilineCode)).toBe(
      streamingMultilineCode,
    );
  });

  it("never closes an outer fence on a list-prefixed marker like `- ~~~`", () => {
    const fencedWithListMarker = [
      "~~~md",
      "- ~~~",
      `::visual{blob="${HASH_A}" title="Still fenced"}`,
      "~~~",
      `::visual{blob="${HASH_B}" title="After outer fence"}`,
    ].join("\n");

    const parsed = parseVisualDirectives(fencedWithListMarker);
    expect(parsed.visuals.map((v) => v.title)).toEqual(["After outer fence"]);
    expect(countVisualDirectiveOccurrences(fencedWithListMarker)).toBe(1);
    expect(parsed.cleanMarkdown).toContain(`::visual{blob="${HASH_A}" title="Still fenced"}`);

    const streamingListMarker = ["~~~md", "- ~~~", '::visual{blob="sha256:abc'].join("\n");
    expect(stripTrailingIncompleteVisualDirective(streamingListMarker)).toBe(streamingListMarker);
  });
});
