import {
  type AudioDirective,
  type DesignDirective,
  splitHtmlEmbedSegments,
  stripInlineCodeSpans,
  type VisualDirective,
} from "@pitchfork/core";

export { stripInlineCodeSpans };

export type RichEmbedSegment =
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "design"; readonly directive: DesignDirective }
  | { readonly kind: "visual"; readonly directive: VisualDirective }
  | { readonly kind: "audio"; readonly directive: AudioDirective }
  | { readonly kind: "html-embed"; readonly code: string; readonly lang: string }
  | { readonly kind: "html-embed-streaming"; readonly lang: string };

/**
 * Splits assistant Markdown into alternating prose segments, standalone `::design{...}`
 * live embed directives, standalone `::visual{...}` proof cards, standalone `::audio{...}`
 * audio player cards, and fenced `html-embed` / `html-preview` interactive HTML blocks.
 * Delegates parsing to `@pitchfork/core`'s `splitHtmlEmbedSegments`.
 */
export function splitRichEmbedSegments(
  source: string,
  options?: { readonly streaming?: boolean },
): RichEmbedSegment[] {
  return splitHtmlEmbedSegments(source, options).map((seg) =>
    seg.kind === "html-embed" ? { kind: "html-embed", code: seg.code, lang: seg.lang } : seg,
  );
}
