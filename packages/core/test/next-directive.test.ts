import { parseNextDirective, stripTrailingIncompleteNextDirective } from "@pitchfork/core";
import { describe, expect, it } from "vitest";

describe("parseNextDirective", () => {
  it("returns original markdown and null when no directive exists", () => {
    const md = "All tests passed.\n\nNo further changes needed.";
    expect(parseNextDirective(md)).toEqual({ cleanMarkdown: md, next: null });
  });

  it("parses summary, result, reply, do, and btw and strips directive line cleanly", () => {
    const md = [
      "Updated the retry handler.",
      "",
      '::next{summary="Retry backoff added" result="3 tests pass" reply="👍 Ship it|🧪 Add tests first" do="📄 Write up the plan as a page|🔍 Audit timeouts" btw="🐛 The fallback queue has no cap."}',
    ].join("\n");

    const parsed = parseNextDirective(md);
    expect(parsed.cleanMarkdown).toBe("Updated the retry handler.");
    expect(parsed.next).toEqual({
      summary: "Retry backoff added",
      result: "3 tests pass",
      replies: [
        { label: "👍 Ship it", draftText: "👍 Ship it" },
        { label: "🧪 Add tests first", draftText: "🧪 Add tests first" },
      ],
      asks: [
        { label: "📄 Write up the plan as a page", draftText: "📄 Write up the plan as a page" },
        { label: "🔍 Audit timeouts", draftText: "🔍 Audit timeouts" },
      ],
      btw: [
        {
          text: "🐛 The fallback queue has no cap.",
          actions: [
            {
              label: "Fix this",
              draftText: "Fix this: The fallback queue has no cap.",
            },
          ],
        },
      ],
    });
  });

  it("falls back to legacy explore attribute when btw is absent or empty", () => {
    const fromAbsent = parseNextDirective('Done.\n::next{explore="Old config key is unused."}');
    expect(fromAbsent.next?.btw).toEqual([{ text: "Old config key is unused.", actions: [] }]);

    const fromEmpty = parseNextDirective(
      'Done.\n::next{btw=" | " explore="🐛 Dead branch in router."}',
    );
    expect(fromEmpty.next?.btw).toEqual([
      {
        text: "🐛 Dead branch in router.",
        actions: [{ label: "Fix this", draftText: "Fix this: Dead branch in router." }],
      },
    ]);

    const btwWins = parseNextDirective(
      'Done.\n::next{btw="Keep this note." explore="Ignore legacy note."}',
    );
    expect(btwWins.next?.btw).toEqual([{ text: "Keep this note.", actions: [] }]);
  });

  it("splits btw inline actions after the LAST -> so note arrows are preserved", () => {
    const md =
      'Checked mapper.\n::next{btw="a -> b mapping drops defaults -> Update mapping ; Ignore ; File task"}';
    const parsed = parseNextDirective(md);
    expect(parsed.next?.btw).toEqual([
      {
        text: "a -> b mapping drops defaults",
        actions: [
          { label: "Update mapping", draftText: "Update mapping: a -> b mapping drops defaults" },
          { label: "Ignore", draftText: "Ignore: a -> b mapping drops defaults" },
          { label: "File task", draftText: "File task: a -> b mapping drops defaults" },
        ],
      },
    ]);
  });

  it("supports bug text prefixes and leaves plain non-bug notes without actions", () => {
    const md =
      'Reviewed.\n::next{btw="bug: timeout value is hardcoded | [bug] missing null guard | Docs still mention old flag."}';
    const parsed = parseNextDirective(md);
    expect(parsed.next?.btw).toEqual([
      {
        text: "bug: timeout value is hardcoded",
        actions: [{ label: "Fix this", draftText: "Fix this: timeout value is hardcoded" }],
      },
      {
        text: "[bug] missing null guard",
        actions: [{ label: "Fix this", draftText: "Fix this: missing null guard" }],
      },
      {
        text: "Docs still mention old flag.",
        actions: [],
      },
    ]);
  });

  it("supports escaped quotes and braces inside quoted attribute values", () => {
    const md =
      'Done.\n::next{summary="Handle {x} safely" reply="Use \\"strict\\" mode|Keep {default}" btw="Template {id} is unchecked."}';
    const parsed = parseNextDirective(md);
    expect(parsed.cleanMarkdown).toBe("Done.");
    expect(parsed.next).toEqual({
      summary: "Handle {x} safely",
      replies: [
        { label: 'Use "strict" mode', draftText: 'Use "strict" mode' },
        { label: "Keep {default}", draftText: "Keep {default}" },
      ],
      asks: [],
      btw: [{ text: "Template {id} is unchecked.", actions: [] }],
    });
  });

  it("deduplicates case-insensitively, drops empties, and enforces item caps", () => {
    const md = [
      "Options:",
      '::next{reply="One|one| |Two|Three|Four|Five|Six|Seven" do="A|B|C|D|E|F|G|a" btw="N1|n1|N2|N3|N4"}',
    ].join("\n");
    const parsed = parseNextDirective(md);
    expect(parsed.next?.replies.map((c) => c.label)).toEqual([
      "One",
      "Two",
      "Three",
      "Four",
      "Five",
      "Six",
    ]);
    expect(parsed.next?.asks.map((c) => c.label)).toEqual(["A", "B", "C", "D", "E", "F"]);
    expect(parsed.next?.btw.map((n) => n.text)).toEqual(["N1", "N2", "N3"]);
  });

  it("ignores directives inside fenced code blocks and inline backticks", () => {
    const md = [
      'Example syntax: `::next{reply="Not a directive"}`',
      "",
      "```md",
      '::next{reply="Inside backtick fence"}',
      "```",
      "",
      "~~~text",
      '::next{reply="Inside tilde fence"}',
      "~~~",
      "",
      '::next{reply="Real choice"}',
    ].join("\n");

    const parsed = parseNextDirective(md);
    expect(parsed.cleanMarkdown).toBe(
      [
        'Example syntax: `::next{reply="Not a directive"}`',
        "",
        "```md",
        '::next{reply="Inside backtick fence"}',
        "```",
        "",
        "~~~text",
        '::next{reply="Inside tilde fence"}',
        "~~~",
      ].join("\n"),
    );
    expect(parsed.next).toEqual({
      replies: [{ label: "Real choice", draftText: "Real choice" }],
      asks: [],
      btw: [],
    });
  });

  it("returns null directive when fenced examples are the only occurrences", () => {
    const md = '```md\n::next{reply="Nope"}\n```';
    expect(parseNextDirective(md)).toEqual({ cleanMarkdown: md, next: null });
  });

  it("strips multiple standalone directive lines and uses the last valid directive", () => {
    const md = [
      "First line.",
      '::next{reply="Old"}',
      "",
      "Second line.",
      '::next{reply="New"}',
    ].join("\n");
    const parsed = parseNextDirective(md);
    expect(parsed.cleanMarkdown).toBe("First line.\n\nSecond line.");
    expect(parsed.next?.replies).toEqual([{ label: "New", draftText: "New" }]);
  });
});

describe("stripTrailingIncompleteNextDirective", () => {
  it("strips half-typed trailing directive lines during streaming", () => {
    expect(stripTrailingIncompleteNextDirective('All set.\n\n::next{reply="👍 Sh')).toBe(
      "All set.",
    );
    expect(stripTrailingIncompleteNextDirective("All set.\n::next")).toBe("All set.");
    expect(stripTrailingIncompleteNextDirective('All set.\n  ::next{summary="Half')).toBe(
      "All set.",
    );
  });

  it("preserves incomplete syntax inside an open fenced code block", () => {
    const fenced = 'Example:\n```md\n::next{reply="partial';
    expect(stripTrailingIncompleteNextDirective(fenced)).toBe(fenced);
  });

  it("does not strip earlier prose when a malformed directive is followed by a blank line and text", () => {
    const md = "::next{unclosed\n\nReal paragraph follows.";
    expect(stripTrailingIncompleteNextDirective(md)).toBe(md);
  });
});
