import { describe, expect, it } from "vitest";
import { splitRichEmbedSegments } from "../src/lib/embed-segments";
import {
  createEntityPillResolver,
  hydrateEntityPillsInElement,
  transformEntityPillsInHtml,
} from "../src/lib/entity-pills";
import { parseMarkdownToHtml, renderMarkdown, renderStreamingMarkdown } from "../src/lib/markdown";
import { cleanAssistantStreamingText, stripSilentDirectives } from "../src/lib/next-directive";

const PG_ULID = "pg_01MAYAXHHZD056G4F1EX9BGYNH";
const PG_OTHER = "pg_01MAYAXHHZD056G4F1EX9BOTHR";
const DSN_ULID = "dsn_01MAYAXHHZD056G4F1EX9BZVGQ";
const THR_ULID = "thr_01MAYAXHHZD056G4F1EX9BTA4F";

const RESOLVER = createEntityPillResolver({
  pages: {
    [PG_ULID]: { title: "Resolved Page Title" },
  },
  designs: {
    [DSN_ULID]: { title: "Resolved Design Title" },
  },
  threads: {
    [THR_ULID]: { title: "Active Worker", status: "active" },
  },
});

describe("inline ::page and ::design directives in Desktop Markdown", () => {
  it("renders inline ::page inside sentence, bullet, blockquote, and heading as clickable pills", () => {
    const md = [
      `Published in ::page{id="${PG_ULID}" title="Blood Kaizen Plan"} (done).`,
      "",
      `- Bullet ref ::page{id="${PG_ULID}" title="Kaizen Checklist"}`,
      "",
      `> Quoted ::page{id="${PG_ULID}" title="Quoted Spec"}`,
      "",
      `## See ::page{id="${PG_ULID}" title="Heading Spec"}`,
    ].join("\n");

    const html = parseMarkdownToHtml(md, { resolveEntity: RESOLVER });

    expect(html).not.toContain("::page{");
    expect(html).not.toContain("md-page-card");
    expect(html).toContain(
      `<p>Published in <button type="button" class="md-entity-pill" data-entity-kind="page" data-entity-id="${PG_ULID}" data-entity-resolved="1" data-entity-title-explicit="1" title="Blood Kaizen Plan (${PG_ULID})">`,
    );
    expect(html).toContain('<span class="md-entity-pill-label">Blood Kaizen Plan</span>');
    expect(html).toContain('<li>Bullet ref <button type="button" class="md-entity-pill"');
    expect(html).toContain("Kaizen Checklist");
    expect(html).toContain('<blockquote>\n<p>Quoted <button type="button"');
    expect(html).toContain("Quoted Spec");
    expect(html).toContain('<h2>See <button type="button"');
    expect(html).toContain("Heading Spec");
  });

  it("falls back to resolvePageTitle, resolveEntity, and compact short label when title is omitted", () => {
    const fromOption = parseMarkdownToHtml(`Open ::page{id="${PG_OTHER}"}`, {
      resolvePageTitle: (id) => (id === PG_OTHER ? "Option Title" : undefined),
    });
    expect(fromOption).toContain('data-entity-resolved="1"');
    expect(fromOption).not.toContain("data-entity-title-explicit");
    expect(fromOption).toContain('<span class="md-entity-pill-label">Option Title</span>');

    const fromResolver = parseMarkdownToHtml(`Open ::page{id="${PG_ULID}"}`, {
      resolveEntity: RESOLVER,
    });
    expect(fromResolver).toContain('data-entity-resolved="1"');
    expect(fromResolver).toContain('<span class="md-entity-pill-label">Resolved Page Title</span>');

    const fallback = parseMarkdownToHtml(`Open ::page{id="${PG_OTHER}"}`);
    expect(fallback).toContain('data-entity-resolved="0"');
    expect(fallback).toContain('<span class="md-entity-pill-label">Page · 01MA…OTHR</span>');
  });

  it("keeps standalone ::page as .md-page-card while rendering inline ::page as pill in the same message", () => {
    const md = [
      `Inline ::page{id="${PG_ULID}" title="Inline Pill"} note.`,
      "",
      `::page{id="${PG_OTHER}" title="Standalone Card" subtitle="Full block"}`,
    ].join("\n");

    const html = parseMarkdownToHtml(md, { resolveEntity: RESOLVER });

    expect(html).toContain(
      `class="md-entity-pill" data-entity-kind="page" data-entity-id="${PG_ULID}"`,
    );
    expect(html).toContain(
      `class="md-page-card" data-page-id="${PG_OTHER}" data-page-title="Standalone Card" data-page-subtitle="Full block"`,
    );
    expect(html).not.toContain('<p><button type="button" class="md-page-card"');
  });

  it("renders inline ::design as clickable pill with data-design-screen while standalone keeps DesignEmbedCard splitting", () => {
    const md = [
      `Review ::design{id="${DSN_ULID}" screen="scr_hero" title="Hero Mock"} in prose.`,
      "",
      `::design{id="${DSN_ULID}" screen="scr_v2" title="Standalone Canvas"}`,
    ].join("\n");

    const segments = splitRichEmbedSegments(md);
    expect(segments).toEqual([
      {
        kind: "markdown",
        text: `Review ::design{id="${DSN_ULID}" screen="scr_hero" title="Hero Mock"} in prose.`,
      },
      {
        kind: "design",
        directive: { id: DSN_ULID, screen: "scr_v2", title: "Standalone Canvas" },
      },
    ]);

    const html = parseMarkdownToHtml(segments[0]?.kind === "markdown" ? segments[0].text : "", {
      resolveEntity: RESOLVER,
    });
    expect(html).not.toContain("::design{");
    expect(html).toContain(
      `class="md-entity-pill" data-entity-kind="design" data-entity-id="${DSN_ULID}" data-entity-resolved="1" data-design-screen="scr_hero" data-entity-title-explicit="1" title="Hero Mock · scr_hero (${DSN_ULID})"`,
    );
    expect(html).toContain('<span class="md-entity-pill-label">Hero Mock</span>');

    // Standalone ::design stays raw if passed directly to parseMarkdownToHtml
    const direct = parseMarkdownToHtml(md, { resolveEntity: RESOLVER });
    expect(direct).toContain(
      `::design{id=&quot;${DSN_ULID}&quot; screen=&quot;scr_v2&quot; title=&quot;Standalone Canvas&quot;}`,
    );
    expect(direct).toContain('data-design-screen="scr_hero"');
  });

  it("leaves fenced code blocks and inline backticks untouched", () => {
    const md = [
      `Inline code: \`::page{id="${PG_ULID}" title="No"}\` and \`::design{id="${DSN_ULID}"}\`.`,
      "",
      "```md",
      `::page{id="${PG_ULID}" title="Fenced Page"}`,
      `::design{id="${DSN_ULID}" screen="scr_1" title="Fenced Design"}`,
      "```",
    ].join("\n");

    const html = parseMarkdownToHtml(md, { resolveEntity: RESOLVER });
    expect(html).not.toContain("md-entity-pill");
    expect(html).not.toContain("md-page-card");
    expect(html).toContain(`<code>::page{id=&quot;${PG_ULID}&quot; title=&quot;No&quot;}</code>`);
    expect(html).toContain(`<code>::design{id=&quot;${DSN_ULID}&quot;}</code>`);
    expect(html).toContain("Fenced Page");
    expect(html).toContain("Fenced Design");
  });

  it("strips trailing unclosed inline ::page and ::design directives during streaming", () => {
    expect(cleanAssistantStreamingText(`Published in ::page{id="${PG_ULID}`)).toBe("Published in");
    expect(cleanAssistantStreamingText(`Preview ::design{id="${DSN_ULID}`)).toBe("Preview");
    expect(cleanAssistantStreamingText(`Syntax: \`::page{id="${PG_ULID}`)).toBe(
      `Syntax: \`::page{id="${PG_ULID}`,
    );

    const streaming = `${"Intro sentence for streaming cache block. ".repeat(12)}\n\nUpdated ::page{id="${PG_ULID}" title="Live Spec"} now.`;
    const scrubbed = cleanAssistantStreamingText(`${streaming} Trailing ::page{id="${PG_OTHER}`);
    expect(scrubbed).not.toContain(PG_OTHER);
    const html =
      typeof window !== "undefined"
        ? renderStreamingMarkdown(scrubbed, { resolveEntity: RESOLVER })
        : parseMarkdownToHtml(scrubbed, { resolveEntity: RESOLVER });
    expect(html).not.toContain("::page{");
    expect(html).toContain('<span class="md-entity-pill-label">Live Spec</span>');
  });

  it("does not double-wrap already-rendered inline pills and escapes XSS payloads", () => {
    const md = `See ::page{id="${PG_ULID}" title="<img src=x onerror=alert(1)> ${THR_ULID}"}`;
    const once = parseMarkdownToHtml(md, { resolveEntity: RESOLVER });
    expect(once).not.toContain("<img");
    expect(once).toContain("&lt;img src=x onerror=alert(1)&gt;");
    const pillMatches = once.match(/class="md-entity-pill"/g) ?? [];
    expect(pillMatches).toHaveLength(1);
    expect(transformEntityPillsInHtml(once, RESOLVER)).toBe(once);
  });

  it("preserves explicit title attributes through DOMPurify and skips overwriting them on hydrate", () => {
    // Only test DOMPurify when a DOM window exists; Vitest node env may omit window.
    if (typeof window !== "undefined") {
      const sanitized = renderMarkdown(
        `Check ::design{id="${DSN_ULID}" screen="scr_top" title="Explicit"}`,
        { resolveEntity: RESOLVER },
      );
      expect(sanitized).toContain('data-design-screen="scr_top"');
      expect(sanitized).toContain('data-entity-title-explicit="1"');
    }

    const attrs = new Map<string, string>([
      ["data-entity-kind", "page"],
      ["data-entity-id", PG_ULID],
      ["data-entity-resolved", "1"],
      ["data-entity-title-explicit", "1"],
      ["title", `Custom Label (${PG_ULID})`],
    ]);
    const labelEl = { textContent: "Custom Label" };
    const fakePill = {
      getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, val: string) => {
        attrs.set(name, val);
      },
      hasAttribute: (name: string) => attrs.has(name),
      querySelector: (sel: string) => (sel === ".md-entity-pill-label" ? labelEl : null),
    };
    const fakeRoot = {
      querySelectorAll: () => [fakePill],
    } as unknown as ParentNode;

    const updated = hydrateEntityPillsInElement(fakeRoot, RESOLVER);
    expect(updated).toBe(0);
    expect(labelEl.textContent).toBe("Custom Label");
  });

  it("refreshes renderMarkdown cache when entity title changes for inline ::design without explicit title", () => {
    if (typeof window === "undefined") return;
    const md = `Open ::design{id="dsn_custom_slug"}`;
    const first = renderMarkdown(md, {
      resolveEntity: createEntityPillResolver({
        designs: { dsn_custom_slug: { title: "Draft One" } },
      }),
    });
    const second = renderMarkdown(md, {
      resolveEntity: createEntityPillResolver({
        designs: { dsn_custom_slug: { title: "Draft Two" } },
      }),
    });
    expect(first).toContain("Draft One");
    expect(second).toContain("Draft Two");
  });

  it("preserves literal ::silent in generic markdown (Wiki/Pages/File previews) while assistant helpers strip stray directives", () => {
    // Generic parseMarkdownToHtml must NEVER strip ::silent so Wiki, Pages, and File previews stay intact.
    const wikiHtml = parseMarkdownToHtml('::silent{reason="docs"}\n\nWiki body');
    expect(wikiHtml).toContain("::silent{reason=&quot;docs&quot;}");
    expect(wikiHtml).toContain("<p>Wiki body</p>");

    // Assistant chat stripping handles leading, standalone, and multiline legacy silent directives.
    expect(
      stripSilentDirectives(
        '::silent{reason="Building packages/cli..."} Everything from this morning is now shipped.',
      ),
    ).toBe("Everything from this morning is now shipped.");
    expect(stripSilentDirectives("<silent>waiting</silent>\n\nShipped cleanly.")).toBe(
      "Shipped cleanly.",
    );
    expect(stripSilentDirectives('First.\n\n::silent{reason="checking"}\n\nSecond.')).toBe(
      "First.\n\nSecond.",
    );
    const codePreserved =
      'Use `::silent{reason="brief"}` or fenced:\n\n```md\n::silent{reason="example"}\n<silent/>\n```';
    expect(stripSilentDirectives(codePreserved)).toBe(codePreserved);

    // Every incomplete boundary inside `::silent{reason = "ok"}` stays buffered while streaming.
    for (const partial of [
      "::silent{",
      "::silent{r",
      "::silent{reason",
      "::silent{reason ",
      "::silent{reason=",
      "::silent{reason= ",
      '::silent{reason="ok"',
      '::silent{reason="ok" ',
      '::silent{reason="Building..."}',
    ]) {
      expect(cleanAssistantStreamingText(partial), partial).toBe("");
    }
    expect(cleanAssistantStreamingText('::silent{reason="Building..."} Done now.')).toBe(
      "Done now.",
    );
    expect(cleanAssistantStreamingText('Tip: `::silent{reason="brief"}` works.')).toBe(
      'Tip: `::silent{reason="brief"}` works.',
    );

    // O(n) linear runtime on 5,000 repeated malformed `::silent{reason="...` lines.
    const pathological = Array.from({ length: 5_000 }, (_, i) => `::silent{reason="line ${i}`).join(
      "\n",
    );
    const startMs = performance.now();
    expect(cleanAssistantStreamingText(pathological)).toBe(pathological);
    expect(performance.now() - startMs).toBeLessThan(500);

    // Indented Markdown code and multiline backtick spans stay untouched.
    expect(stripSilentDirectives("    ::silent\n    code")).toBe("    ::silent\n    code");
    expect(cleanAssistantStreamingText("\t::silent\n\tcode")).toBe("\t::silent\n\tcode");
    expect(cleanAssistantStreamingText("Here is `open\n::silent\nclose` end.")).toBe(
      "Here is `open\n::silent\nclose` end.",
    );

    // Multiline legacy `<silent>...\n...</silent>` between prose strips cleanly.
    expect(
      stripSilentDirectives("Before.\n\n<silent>\nline one\nline two\n</silent>\n\nAfter."),
    ).toBe("Before.\n\nAfter.");

    // Malformed nested `<silent>\n<silent>x</silent>\n</silent>` keeps inner tags intact.
    expect(
      stripSilentDirectives("Before.\n\n<silent>\n<silent>x</silent>\n</silent>\n\nAfter."),
    ).toBe("Before.\n\n<silent>\n<silent>x</silent>\n</silent>\n\nAfter.");

    // Leading blank line before indented code stays intact.
    expect(stripSilentDirectives("\n    ::silent\n    code")).toBe("\n    ::silent\n    code");
    expect(cleanAssistantStreamingText("\n    ::silent\n    code")).toBe(
      "\n    ::silent\n    code",
    );

    // Unclosed outer `<silent>` containing a balanced inner `<silent>x</silent>` stays intact.
    expect(stripSilentDirectives("<silent>\nhello\n<silent>x</silent>")).toBe(
      "<silent>\nhello\n<silent>x</silent>",
    );

    // 8,000 repeated unclosed `<silent>` lines run strictly in O(n) (< 250ms).
    const unclosed8k = Array.from({ length: 8_000 }, () => "<silent>").join("\n");
    const unclosedStart = performance.now();
    expect(stripSilentDirectives(unclosed8k)).toBe(unclosed8k);
    expect(performance.now() - unclosedStart).toBeLessThan(250);
  });
});
