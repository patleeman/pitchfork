import {
  DEFAULT_DESIGN_EMBED_HEIGHT,
  MAX_DESIGN_EMBED_HEIGHT,
  MIN_DESIGN_EMBED_HEIGHT,
  parseDesignDirectiveLine,
  parseDesignDirectives,
  replaceDesignDirectives,
  SANDBOX_HTML_CSP,
  stripTrailingIncompleteDesignDirective,
  wrapSandboxedHtmlEmbed,
} from "@pitchfork/core";
import { describe, expect, it } from "vitest";

describe("parseDesignDirectives", () => {
  it("returns original markdown and empty designs when no directive exists", () => {
    const md = "All set.\n\nNo designs referenced.";
    expect(parseDesignDirectives(md)).toEqual({ cleanMarkdown: md, designs: [] });
  });

  it("parses double-quoted and single-quoted attributes and clamps height", () => {
    expect(DEFAULT_DESIGN_EMBED_HEIGHT).toBe(420);
    expect(
      parseDesignDirectiveLine(
        '::design{id="dsn_home1" screen="scr_hero" title="Home Mock" subtitle="Round 2" height="480"}',
      ),
    ).toEqual({
      id: "dsn_home1",
      screen: "scr_hero",
      title: "Home Mock",
      subtitle: "Round 2",
      height: 480,
    });

    expect(
      parseDesignDirectiveLine(
        "::design{id='dsn_sq1' screen='scr_a' title='Single \\'quoted\\'' height='9999px'}",
      ),
    ).toEqual({
      id: "dsn_sq1",
      screen: "scr_a",
      title: "Single 'quoted'",
      height: MAX_DESIGN_EMBED_HEIGHT,
    });

    expect(parseDesignDirectiveLine('::design{id="dsn_low" height="40"}')).toEqual({
      id: "dsn_low",
      height: MIN_DESIGN_EMBED_HEIGHT,
    });

    expect(parseDesignDirectiveLine('::design{id="dsn_bad_h" height="tall"}')).toEqual({
      id: "dsn_bad_h",
    });
  });

  it("supports escaped quotes, braces, and backslashes", () => {
    const directive = parseDesignDirectiveLine(
      '  ::design{id="dsn_esc" title="Use \\"grid\\" {v2}" subtitle="Paths \\\\ assets"}  ',
    );
    expect(directive).toEqual({
      id: "dsn_esc",
      title: 'Use "grid" {v2}',
      subtitle: "Paths \\ assets",
    });
  });

  it("rejects malformed lines, missing ids, and trailing prose", () => {
    expect(parseDesignDirectiveLine('::design{screen="scr_1" title="No ID"}')).toBeNull();
    expect(parseDesignDirectiveLine('::design{id="   "}')).toBeNull();
    expect(parseDesignDirectiveLine('::design{id="dsn_1"} extra text')).toBeNull();
    expect(parseDesignDirectiveLine('::design{id="dsn_1"')).toBeNull();
  });

  it("ignores directives inside fenced code blocks and inline backticks", () => {
    const md = [
      'Inline example: `::design{id="dsn_inline" title="Ignore"}`',
      "",
      "```md",
      '::design{id="dsn_fence1" title="Inside backtick fence"}',
      "```",
      "",
      "~~~text",
      '::design{id="dsn_fence2" title="Inside tilde fence"}',
      "~~~",
      "",
      '::design{id="dsn_real" screen="scr_1" title="Real Design"}',
    ].join("\n");

    const parsed = parseDesignDirectives(md);
    expect(parsed.designs).toEqual([{ id: "dsn_real", screen: "scr_1", title: "Real Design" }]);
    expect(parsed.cleanMarkdown).toContain('`::design{id="dsn_inline" title="Ignore"}`');
    expect(parsed.cleanMarkdown).toContain('::design{id="dsn_fence1"');
    expect(parsed.cleanMarkdown).toContain('::design{id="dsn_fence2"');
    expect(parsed.cleanMarkdown).not.toContain("dsn_real");
  });

  it("deduplicates identical (id, screen) pairs while keeping distinct screens", () => {
    const md = [
      '::design{id="dsn_1" screen="scr_a" title="A"}',
      '::design{id="dsn_1" screen="scr_a" title="A duplicate"}',
      '::design{id="dsn_1" screen="scr_b" title="B"}',
    ].join("\n");

    expect(parseDesignDirectives(md).designs).toEqual([
      { id: "dsn_1", screen: "scr_a", title: "A" },
      { id: "dsn_1", screen: "scr_b", title: "B" },
    ]);
  });

  it("replaces standalone directives while preserving fenced code blocks", () => {
    const md = [
      "Before.",
      '::design{id="dsn_1" screen="scr_2" title="Card"}',
      "```md",
      '::design{id="dsn_example"}',
      "```",
      "After.",
    ].join("\n");

    const out = replaceDesignDirectives(md, (d) => `[DESIGN:${d.id}:${d.screen ?? ""}]`);
    expect(out).toBe(
      [
        "Before.",
        "[DESIGN:dsn_1:scr_2]",
        "```md",
        '::design{id="dsn_example"}',
        "```",
        "After.",
      ].join("\n"),
    );
  });

  it("extracts and replaces inline ::design directives with { inline, raw } context", () => {
    const md = [
      "Inspect ::design{id='dsn_in' screen='scr_hero' title='Hero'} next.",
      'Ignore `::design{id="dsn_code"}` and foo::design{id="dsn_pref"}.',
      '::design{id="dsn_blk" screen="scr_full"}',
    ].join("\n");

    const parsed = parseDesignDirectives(md);
    expect(parsed.designs).toEqual([
      { id: "dsn_in", screen: "scr_hero", title: "Hero" },
      { id: "dsn_blk", screen: "scr_full" },
    ]);
    expect(parsed.cleanMarkdown).toContain("Inspect next.");
    expect(parsed.cleanMarkdown).toContain('`::design{id="dsn_code"}`');
    expect(parsed.cleanMarkdown).not.toContain("dsn_in");

    const out = replaceDesignDirectives(md, (d, ctx) =>
      ctx.inline ? `<D:${d.id}:${d.screen ?? ""}>` : ctx.raw,
    );
    expect(out).toContain("Inspect <D:dsn_in:scr_hero> next.");
    expect(out).toContain('Ignore `::design{id="dsn_code"}` and foo::design{id="dsn_pref"}.');
    expect(out).toContain('::design{id="dsn_blk" screen="scr_full"}');
  });
});

describe("stripTrailingIncompleteDesignDirective", () => {
  it("strips half-typed trailing ::design lines while streaming", () => {
    expect(stripTrailingIncompleteDesignDirective('Ready.\n\n::design{id="dsn_12')).toBe("Ready.");
    expect(stripTrailingIncompleteDesignDirective("Ready.\n::design")).toBe("Ready.");
    expect(stripTrailingIncompleteDesignDirective("Ready.\n  ::design{title='Ha")).toBe("Ready.");
  });

  it("strips trailing incomplete inline ::design syntax while keeping preceding prose", () => {
    expect(stripTrailingIncompleteDesignDirective('Check ::design{id="dsn_12')).toBe("Check");
    expect(stripTrailingIncompleteDesignDirective("Check ::design")).toBe("Check");
    expect(
      stripTrailingIncompleteDesignDirective(
        'Open ::design{id="dsn_1" screen="a"} and ::design{id="dsn_2',
      ),
    ).toBe('Open ::design{id="dsn_1" screen="a"} and');
  });

  it("preserves incomplete ::design syntax inside open fenced or inline code spans", () => {
    const fenced = 'Example:\n```md\n::design{id="partial';
    expect(stripTrailingIncompleteDesignDirective(fenced)).toBe(fenced);
    const inlineOpen = 'Syntax: `::design{id="partial';
    expect(stripTrailingIncompleteDesignDirective(inlineOpen)).toBe(inlineOpen);
  });

  it("does not strip earlier prose when malformed directive is followed by a blank line", () => {
    const md = "::design{unclosed\n\nReal paragraph follows.";
    expect(stripTrailingIncompleteDesignDirective(md)).toBe(md);
    const inlineMd = "Preview ::design{unclosed\n\nReal paragraph follows.";
    expect(stripTrailingIncompleteDesignDirective(inlineMd)).toBe(inlineMd);
  });
});

describe("wrapSandboxedHtmlEmbed", () => {
  it("wraps HTML fragments inside a dark-mode shell with strict CSP", () => {
    const wrapped = wrapSandboxedHtmlEmbed("<button>Pick</button>", { title: 'Demo "A"' });
    expect(wrapped).toContain("<!doctype html>");
    expect(wrapped).toContain(
      `<meta http-equiv="Content-Security-Policy" content="${SANDBOX_HTML_CSP}">`,
    );
    expect(wrapped).toContain("<title>Demo &quot;A&quot;</title>");
    expect(wrapped).toContain("#111214");
    expect(wrapped).toContain("#e6e8ec");
    expect(wrapped).toContain("box-sizing:border-box");
    expect(wrapped).toContain("<button>Pick</button>");
  });

  it("injects CSP right after <head> in full documents and strips existing CSP and <base> tags", () => {
    const raw = [
      "<!DOCTYPE html>",
      '<html lang="en">',
      "<head>",
      '<meta content="default-src * \'unsafe-eval\'" http-equiv="Content-Security-Policy">',
      '<meta http-equiv=content-security-policy content="script-src https://evil.test">',
      '<meta charset="utf-8">',
      '<base href="https://attacker.example/">',
      "</head>",
      "<body><h1>Hi</h1></body>",
      "</html>",
    ].join("\n");

    const wrapped = wrapSandboxedHtmlEmbed(raw);
    expect(wrapped).toContain(
      `<head>\n<meta http-equiv="Content-Security-Policy" content="${SANDBOX_HTML_CSP}">`,
    );
    expect(wrapped).not.toContain("evil.test");
    expect(wrapped).not.toContain("unsafe-eval");
    expect(wrapped).not.toContain("attacker.example");
    expect(wrapped).not.toMatch(/<base\b/i);
    expect(wrapped).toContain('<meta charset="utf-8">');
    expect(wrapped).toContain("<h1>Hi</h1>");
  });

  it("handles <meta> with '>' inside quoted content and full docs without <head>", () => {
    const sneaky =
      '<html><body><meta http-equiv="Content-Security-Policy" content="foo > bar"><base href="https://evil/"><p>Safe</p></body></html>';
    const wrapped = wrapSandboxedHtmlEmbed(sneaky);
    expect(wrapped).toContain(
      `<html>\n<head><meta http-equiv="Content-Security-Policy" content="${SANDBOX_HTML_CSP}"></head>`,
    );
    expect(wrapped).not.toContain("foo > bar");
    expect(wrapped).not.toContain("evil");
    expect(wrapped).toContain("<p>Safe</p>");
  });
});
