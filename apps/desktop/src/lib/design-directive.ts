// Re-exports shared `::design{...}` directive and sandboxed HTML embed helpers from `@pitchfork/core`.
export {
  DEFAULT_DESIGN_EMBED_HEIGHT,
  type DesignDirective,
  type DesignDirectiveContext,
  MAX_DESIGN_EMBED_HEIGHT,
  MIN_DESIGN_EMBED_HEIGHT,
  type ParsedDesignContent,
  parseDesignDirectiveLine,
  parseDesignDirectives,
  replaceDesignDirectives,
  SANDBOX_HTML_CSP,
  stripTrailingIncompleteDesignDirective,
  type WrapSandboxedHtmlOptions,
  wrapSandboxedHtmlEmbed,
} from "@pitchfork/core";
