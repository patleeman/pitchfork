// Re-exports shared `::page{...}` directive helpers from `@pitchfork/core`.
export {
  type PageDirective,
  type PageDirectiveContext,
  type ParsedPageContent,
  parsePageDirectiveLine,
  parsePageDirectives,
  replacePageDirectives,
  stripTrailingIncompletePageDirective,
} from "@pitchfork/core";
