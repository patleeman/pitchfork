import { HTML_EMBED_LANG_RE, splitHtmlEmbedSegments, stripInlineCodeSpans } from "@pitchfork/core";
import { describe, expect, it } from "vitest";

describe("HTML_EMBED_LANG_RE", () => {
  it("matches html-embed and html-preview case-insensitively", () => {
    expect(HTML_EMBED_LANG_RE.test("html-embed")).toBe(true);
    expect(HTML_EMBED_LANG_RE.test("HTML-PREVIEW")).toBe(true);
    expect(HTML_EMBED_LANG_RE.test("html")).toBe(false);
    expect(HTML_EMBED_LANG_RE.test("html-embed-extra")).toBe(false);
  });
});

describe("stripInlineCodeSpans", () => {
  it("removes single- and multi-backtick inline spans while leaving unclosed ticks", () => {
    expect(stripInlineCodeSpans("before `<details>` after")).toBe("before  after");
    expect(stripInlineCodeSpans("a ``<details>`nested`</details>`` b")).toBe("a  b");
    expect(stripInlineCodeSpans("unclosed `tick stays")).toBe("unclosed `tick stays");
  });
});

describe("splitHtmlEmbedSegments", () => {
  it("splits standalone ::design directives and html-embed / html-preview fences", () => {
    const md = [
      "Intro",
      '::design{id="dsn_1" screen="scr_a" title="Hero"}',
      "```html-embed",
      "<button>Go</button>",
      "<p>Ready</p>",
      "```",
      "~~~HTML-PREVIEW",
      "<div>Alt</div>",
      "~~~",
      "Outro",
    ].join("\n");

    expect(splitHtmlEmbedSegments(md)).toEqual([
      { kind: "markdown", text: "Intro" },
      { kind: "design", directive: { id: "dsn_1", screen: "scr_a", title: "Hero" } },
      {
        kind: "html-embed",
        code: "<button>Go</button>\n<p>Ready</p>",
        lang: "html-embed",
        lineCount: 2,
      },
      { kind: "html-embed", code: "<div>Alt</div>", lang: "html-preview", lineCount: 1 },
      { kind: "markdown", text: "Outro" },
    ]);
  });

  it("can leave ::design directives inside markdown when parseDesignDirectives is false", () => {
    const md = 'Intro\n::design{id="dsn_1"}\n```html-embed\n<div>Hi</div>\n```';
    expect(splitHtmlEmbedSegments(md, { parseDesignDirectives: false })).toEqual([
      { kind: "markdown", text: 'Intro\n::design{id="dsn_1"}' },
      { kind: "html-embed", code: "<div>Hi</div>", lang: "html-embed", lineCount: 1 },
    ]);
  });

  it("emits streaming placeholder for unclosed html-embed fence when streaming is true", () => {
    const md = "Preview:\n```html-embed\n<div>partial";
    expect(splitHtmlEmbedSegments(md, { streaming: true })).toEqual([
      { kind: "markdown", text: "Preview:" },
      { kind: "html-embed-streaming", lang: "html-embed" },
    ]);
    expect(splitHtmlEmbedSegments(md, { streaming: false })).toEqual([
      { kind: "markdown", text: "Preview:" },
      { kind: "html-embed", code: "<div>partial", lang: "html-embed", lineCount: 1 },
    ]);
  });

  it("keeps embeds and directives inside <details> blocks and other code fences intact", () => {
    const md = [
      "<details>",
      "<summary>More</summary>",
      "```html-embed",
      "<div>Inside details</div>",
      "```",
      '::design{id="dsn_hidden"}',
      "</details>",
      "```md",
      '::design{id="dsn_fenced"}',
      "```",
    ].join("\n");

    expect(splitHtmlEmbedSegments(md)).toEqual([{ kind: "markdown", text: md }]);
  });
});
