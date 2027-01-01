import {
  parsePageDirectiveLine,
  parsePageDirectives,
  replacePageDirectives,
  stripTrailingIncompletePageDirective,
} from "@pitchfork/core";
import { describe, expect, it } from "vitest";

describe("parsePageDirectives", () => {
  it("returns original markdown and empty pages when no directive exists", () => {
    const md = "All set.\n\nNo pages referenced.";
    expect(parsePageDirectives(md)).toEqual({ cleanMarkdown: md, pages: [] });
  });

  it("parses id, optional title, and optional subtitle and strips directive lines cleanly", () => {
    const md = [
      "Saved the architecture spec.",
      "",
      '::page{id="pg_abc123" title="Architecture Spec" subtitle="Updated Q4 draft"}',
      '::page{id="pg_def456"}',
    ].join("\n");

    const parsed = parsePageDirectives(md);
    expect(parsed.cleanMarkdown).toBe("Saved the architecture spec.");
    expect(parsed.pages).toEqual([
      { id: "pg_abc123", title: "Architecture Spec", subtitle: "Updated Q4 draft" },
      { id: "pg_def456" },
    ]);
  });

  it("supports escaped quotes and braces inside attribute values", () => {
    const directive = parsePageDirectiveLine(
      '  ::page{id="pg_esc1" title="Use \\"strict\\" {mode}" subtitle="Notes \\\\ refs"}  ',
    );
    expect(directive).toEqual({
      id: "pg_esc1",
      title: 'Use "strict" {mode}',
      subtitle: "Notes \\ refs",
    });
  });

  it("rejects directives missing a non-empty id or containing trailing prose", () => {
    expect(parsePageDirectiveLine('::page{title="No ID"}')).toBeNull();
    expect(parsePageDirectiveLine('::page{id="   " title="Blank ID"}')).toBeNull();
    expect(parsePageDirectiveLine('::page{id="pg_1"} trailing')).toBeNull();
    expect(parsePageDirectiveLine('::page{id="pg_1"')).toBeNull();
  });

  it("ignores directives inside fenced code blocks and inline backticks", () => {
    const md = [
      'Inline example: `::page{id="pg_inline" title="Nope"}`',
      "",
      "```md",
      '::page{id="pg_fence1" title="Inside backtick fence"}',
      "```",
      "",
      "~~~text",
      '::page{id="pg_fence2" title="Inside tilde fence"}',
      "~~~",
      "",
      '::page{id="pg_real" title="Real Page"}',
    ].join("\n");

    const parsed = parsePageDirectives(md);
    expect(parsed.pages).toEqual([{ id: "pg_real", title: "Real Page" }]);
    expect(parsed.cleanMarkdown).toContain('`::page{id="pg_inline" title="Nope"}`');
    expect(parsed.cleanMarkdown).toContain('::page{id="pg_fence1" title="Inside backtick fence"}');
    expect(parsed.cleanMarkdown).toContain('::page{id="pg_fence2" title="Inside tilde fence"}');
    expect(parsed.cleanMarkdown).not.toContain("pg_real");
  });

  it("replaces standalone directives in place while preserving fenced examples", () => {
    const md = [
      "Before.",
      '::page{id="pg_1" title="Spec"}',
      "```md",
      '::page{id="pg_example" title="Example"}',
      "```",
      "After.",
    ].join("\n");

    const replaced = replacePageDirectives(md, (d) => `[PAGE:${d.id}:${d.title ?? ""}]`);
    expect(replaced).toBe(
      [
        "Before.",
        "[PAGE:pg_1:Spec]",
        "```md",
        '::page{id="pg_example" title="Example"}',
        "```",
        "After.",
      ].join("\n"),
    );
  });

  it("deduplicates repeated page IDs when extracting", () => {
    const md = '::page{id="pg_dup" title="First"}\n::page{id="pg_dup" title="Second"}';
    expect(parsePageDirectives(md).pages).toEqual([{ id: "pg_dup", title: "First" }]);
  });

  it("extracts inline ::page directives and removes them cleanly from prose", () => {
    const md = [
      'Published in ::page{id="pg_inline1" title="Blood Kaizen"} (done).',
      '- See ::page{id="pg_inline2" title="Notes"}.',
      '> Check ::page{id="pg_inline1" title="Duplicate"} again.',
      'Code span stays: `::page{id="pg_code" title="Nope"}` and `` `::page{id="pg_code2"}` ``.',
    ].join("\n");

    const parsed = parsePageDirectives(md);
    expect(parsed.pages).toEqual([
      { id: "pg_inline1", title: "Blood Kaizen" },
      { id: "pg_inline2", title: "Notes" },
    ]);
    expect(parsed.cleanMarkdown).toContain("Published in (done).");
    expect(parsed.cleanMarkdown).toContain("- See.");
    expect(parsed.cleanMarkdown).toContain("> Check again.");
    expect(parsed.cleanMarkdown).toContain('`::page{id="pg_code" title="Nope"}`');
    expect(parsed.cleanMarkdown).toContain('`` `::page{id="pg_code2"}` ``');
    expect(parsed.cleanMarkdown).not.toContain("pg_inline1");
    expect(parsed.cleanMarkdown).not.toContain("pg_inline2");
  });

  it("passes { inline, raw } context for standalone vs inline replacements and ignores code/prefixed tokens", () => {
    const md = [
      'Intro ::page{id="pg_in" title="Inline"} here.',
      '- Bullet ::page{id="pg_li" title="Item"}',
      '> Quote ::page{id="pg_qt"}',
      'Ignored `::page{id="pg_code"}`, foo::page{id="pg_prefixed"}, :::page{id="pg_triple"}.',
      '::page{id="pg_blk" title="Block"}',
      "```md",
      '::page{id="pg_fence"}',
      "```",
    ].join("\n");

    const seen: { id: string; inline: boolean; raw: string }[] = [];
    const out = replacePageDirectives(md, (d, ctx) => {
      seen.push({ id: d.id, inline: ctx.inline, raw: ctx.raw });
      return ctx.inline ? `<PILL:${d.id}>` : `<CARD:${d.id}>`;
    });

    expect(seen).toEqual([
      { id: "pg_in", inline: true, raw: '::page{id="pg_in" title="Inline"}' },
      { id: "pg_li", inline: true, raw: '::page{id="pg_li" title="Item"}' },
      { id: "pg_qt", inline: true, raw: '::page{id="pg_qt"}' },
      { id: "pg_blk", inline: false, raw: '::page{id="pg_blk" title="Block"}' },
    ]);
    expect(out).toContain("Intro <PILL:pg_in> here.");
    expect(out).toContain("- Bullet <PILL:pg_li>");
    expect(out).toContain("> Quote <PILL:pg_qt>");
    expect(out).toContain(
      'Ignored `::page{id="pg_code"}`, foo::page{id="pg_prefixed"}, :::page{id="pg_triple"}.',
    );
    expect(out).toContain("<CARD:pg_blk>");
    expect(out).toContain('::page{id="pg_fence"}');
  });
});

describe("stripTrailingIncompletePageDirective", () => {
  it("strips half-typed trailing ::page lines during streaming", () => {
    expect(stripTrailingIncompletePageDirective('Ready.\n\n::page{id="pg_12')).toBe("Ready.");
    expect(stripTrailingIncompletePageDirective("Ready.\n::page")).toBe("Ready.");
    expect(stripTrailingIncompletePageDirective('Ready.\n  ::page{title="Ha')).toBe("Ready.");
  });

  it("strips trailing incomplete inline ::page syntax while keeping preceding prose", () => {
    expect(stripTrailingIncompletePageDirective('Published in ::page{id="pg_12')).toBe(
      "Published in",
    );
    expect(stripTrailingIncompletePageDirective("Published in ::page")).toBe("Published in");
    expect(
      stripTrailingIncompletePageDirective(
        'See ::page{id="pg_1" title="Done"} and ::page{id="pg_2',
      ),
    ).toBe('See ::page{id="pg_1" title="Done"} and');
    expect(
      stripTrailingIncompletePageDirective('Code `::page{id="pg_1"}` then ::page{id="pg_2'),
    ).toBe('Code `::page{id="pg_1"}` then');
  });

  it("preserves incomplete ::page syntax inside open fenced or inline code spans", () => {
    const fenced = 'Example:\n```md\n::page{id="partial';
    expect(stripTrailingIncompletePageDirective(fenced)).toBe(fenced);
    const inlineOpen = 'Syntax: `::page{id="partial';
    expect(stripTrailingIncompletePageDirective(inlineOpen)).toBe(inlineOpen);
  });

  it("does not strip earlier prose when malformed directive is followed by blank line", () => {
    const md = "::page{unclosed\n\nReal paragraph follows.";
    expect(stripTrailingIncompletePageDirective(md)).toBe(md);
    const inlineMd = "Intro ::page{unclosed\n\nReal paragraph follows.";
    expect(stripTrailingIncompletePageDirective(inlineMd)).toBe(inlineMd);
  });
});
