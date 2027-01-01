// Re-exports shared `::audio{...}` directive helpers from `@pitchfork/core`.
export {
  type AudioDirective,
  type AudioDirectiveContext,
  countAudioDirectiveOccurrences,
  type ParsedAudioContent,
  parseAudioDirectiveLine,
  parseAudioDirectives,
  replaceAudioDirectives,
  stripTrailingIncompleteAudioDirective,
} from "@pitchfork/core";
