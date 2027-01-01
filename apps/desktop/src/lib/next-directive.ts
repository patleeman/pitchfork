// Re-exports shared `::next{...}` directive parsing from `@pitchfork/core`
// alongside Desktop-only streaming scrub & bug-note helpers.
import {
  parseNextDirective,
  stripTrailingIncompleteAudioDirective,
  stripTrailingIncompleteDesignDirective,
  stripTrailingIncompleteNextDirective,
  stripTrailingIncompletePageDirective,
  stripTrailingIncompleteVisualDirective,
} from "@pitchfork/core";

export {
  type NextBtwAction,
  type NextBtwNote,
  type NextChip,
  type NextDirective,
  type ParsedNextContent,
  parseNextDirective,
  stripTrailingIncompleteNextDirective,
} from "@pitchfork/core";

const BUG_PREFIX_RE = /^(?:🐛|bug\s*:|\[bug\])\s*/i;

/** Returns true when a By the way note flags a bug catch (`🐛`, `bug:`, or `[bug]`). */
export function isBugBtwNote(text: string): boolean {
  return BUG_PREFIX_RE.test(text.trimStart());
}

export function cleanAssistantStreamingText(text: string): string {
  const withoutIncomplete = stripTrailingIncompleteAudioDirective(
    stripTrailingIncompleteVisualDirective(
      stripTrailingIncompleteDesignDirective(
        stripTrailingIncompletePageDirective(stripTrailingIncompleteNextDirective(text)),
      ),
    ),
  );
  return parseNextDirective(withoutIncomplete).cleanMarkdown;
}
