import { describe, expect, it } from "vitest";
import { splitRichEmbedSegments } from "../src/lib/embed-segments";
import {
  createEntityPillResolver,
  hydrateEntityPillsInElement,
  transformEntityPillsInHtml,
} from "../src/lib/entity-pills";
import { parseMarkdownToHtml, renderMarkdown, renderStreamingMarkdown } from "../src/lib/markdown";
import { cleanAssistantStreamingText } from "../src/lib/next-directive";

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
});
