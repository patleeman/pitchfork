import { oklchCss, over, pct, type Rgb } from "./color";
import { HALO_LAYERS, type ResolvedLook } from "./look";
import { SURFACES } from "./schema";

const opaque = (base: string, share: number, other: string) =>
  `color-mix(in oklch, ${base} ${pct(share)}, ${other})`;
const translucent = (base: string, share: number) =>
  `color-mix(in oklab, ${base} ${pct(share)}, transparent)`;

export type ThemeTokens = Record<`--${string}`, string>;

export const CARD_GAP = 10;
export const CARD_RADIUS = 10;

export const DIFF_CARD_FILL = 0.32;
export const DIFF_GUTTER_ALPHA = 0.9;

export function diffBody(
  look: ResolvedLook,
  surface: "transcript" | "composer",
  scene: Rgb = look.scene,
): Rgb {
  return over(look.canvas, DIFF_CARD_FILL, over(look.canvas, look.alpha[surface], scene));
}

export function haloShadow(color: string): string {
  return HALO_LAYERS.map((layer) => `0 0 ${layer.blur}px ${translucent(color, layer.alpha)}`).join(
    ", ",
  );
}

export const SCENE_ATTRIBUTE = "data-pf-scene";
export const EFFECTS_ATTRIBUTE = "data-pf-effects";
export const STILL_ATTRIBUTE = "data-pf-still";
export const CROSSFADE_ATTRIBUTE = "data-pf-crossfade";
export const GLASS_ATTRIBUTE = "data-pf-glass";
export const HEADING_WEIGHT_ATTRIBUTE = "data-pf-heading-weight";

/** Maps a ResolvedLook onto Pitchfork Desktop's Tailwind v4 design tokens and glass vars. */
export function lookTokens(look: ResolvedLook): ThemeTokens {
  const canvas = oklchCss(look.canvas);
  const ink = oklchCss(look.ink);
  const accent = oklchCss(look.accent);
  const error = oklchCss(look.error);
  const warning = oklchCss(look.warning);
  const success = oklchCss(look.success);
  const sidebar = oklchCss(look.sidebar);
  const selection = oklchCss(look.selection);
  const errorText = opaque(error, look.shares.errorText, "var(--ink)");
  const successText = opaque(success, look.shares.successText, "var(--ink)");
  const warningText = opaque(warning, look.shares.warningText, "var(--ink)");
  const accentText = opaque(accent, look.shares.accentText, "var(--ink)");
  const isLight = look.mode === "light";

  const tokens: ThemeTokens = {
    "--canvas": canvas,
    "--ink": ink,
    "--background": canvas,
    "--foreground": ink,
    "--heading-ink": isLight ? opaque(ink, 0.92, "black") : opaque(ink, 0.72, "white"),
    "--pf-prose-ink": isLight ? opaque(ink, 0.9, "black") : opaque(ink, 0.85, "white"),
    "--sidebar": look.glassy ? translucent(sidebar, look.alpha.sidebar) : sidebar,
    "--sidebar-foreground": ink,
    "--card": look.glassy ? translucent(canvas, look.alpha.transcript) : canvas,
    "--card-foreground": ink,
    "--popover": look.glassy ? translucent(canvas, look.alpha.hud) : canvas,
    "--popover-foreground": ink,
    "--primary": accent,
    "--primary-foreground": oklchCss(look.accentInk),
    "--ring": "var(--primary)",
    "--sidebar-ring": "var(--primary)",
    "--timeline-accent": accentText,
    "--muted-foreground": opaque("var(--ink)", look.shares.muted, "var(--canvas)"),
    "--subtle-foreground": opaque("var(--ink)", look.shares.subtle, "var(--canvas)"),
    "--readback-foreground": opaque("var(--ink)", look.shares.readback, "var(--canvas)"),
    "--destructive": error,
    "--destructive-text": errorText,
    "--sem-danger": errorText,
    "--diff-removed": errorText,
    "--warning": warning,
    "--warning-text": warningText,
    "--sem-warning": warningText,
    "--attention": oklchCss(look.needsYou),
    "--success": successText,
    "--sem-success": successText,
    "--diff-added": successText,
    "--sem-info": accentText,
    "--surface-selected": translucent(selection, look.shares.selection),
    "--sidebar-accent": translucent(selection, look.shares.selection),
    "--pf-user-bubble-bg": look.glassy
      ? translucent(isLight ? "black" : "white", isLight ? 0.065 : 0.1)
      : opaque(ink, 0.085, canvas),
    "--pf-user-bubble-border": translucent(ink, 0.18),
    "--pf-user-bubble-ink": isLight ? opaque(ink, 0.94, "black") : opaque(ink, 0.78, "white"),
    "--border": translucent(ink, isLight ? 0.14 : 0.16),
    "--border-hairline": translucent(ink, isLight ? 0.11 : 0.13),
    "--border-seam": translucent(ink, isLight ? 0.11 : 0.12),
    "--border-seam-vertical": translucent(ink, isLight ? 0.11 : 0.12),
    "--font-sans": look.fonts.body,
    "--font-mono": look.fonts.mono,
    "--radius": `${Math.round((look.radius / 16) * 1000) / 1000}rem`,
    "--pf-font-heading": look.fonts.heading,
    "--pf-font-transcript": look.fonts.transcript ?? look.fonts.body,
    "--pf-accent": accent,
    "--pf-accent-text": accentText,
    "--pf-selection": translucent(selection, Math.min(0.45, look.shares.selection + 0.1)),
    "--pf-worker": oklchCss(look.worker),
    "--pf-needs-you": oklchCss(look.needsYou),
    "--pf-finished": oklchCss(look.finished),
    "--pf-error": oklchCss(look.ripple),
    "--pf-sidebar-solid": sidebar,
    "--pf-glass-saturate": String(Math.round(look.saturate * 100) / 100),
    "--pf-card-gap": `${CARD_GAP}px`,
    "--pf-card-radius": `${CARD_RADIUS}px`,
    "--pf-glass-edge": look.edge
      ? translucent(oklchCss(look.edge), isLight ? 0.28 : 0.18)
      : translucent(ink, isLight ? 0.12 : 0.13),
    "--pf-halo": look.halo > 0 ? haloShadow("var(--canvas)") : "none",
    "--pf-glass-shadow": isLight
      ? "0 8px 30px -12px oklch(0.2 0 0 / 0.14), 0 1px 2px oklch(0.2 0 0 / 0.06)"
      : "0 12px 36px -14px oklch(0 0 0 / 0.55), 0 1px 0 0 oklch(1 0 0 / 0.06) inset",
    "--pf-popover-filter": `blur(14px) saturate(${Math.round(look.saturate * 100) / 100})`,
  };

  if (look.fonts.headingWeight !== undefined) {
    tokens["--pf-font-heading-weight"] = String(look.fonts.headingWeight);
  }
  for (const surface of SURFACES) {
    tokens[`--pf-glass-${surface}`] = translucent(
      surface === "sidebar" ? sidebar : "var(--canvas)",
      look.alpha[surface],
    );
    tokens[`--pf-blur-${surface}`] = `${Math.round(look.blur[surface])}px`;
  }
  return tokens;
}
