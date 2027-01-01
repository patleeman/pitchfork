import type { ThemePackage } from "../schema";

// Pitchfork Desktop's existing 5 solid themes preserved verbatim so stored user
// preferences continue to work seamlessly alongside the 9 live WebGL scenes.
const SANS = '"Inter Variable", Inter, -apple-system, BlinkMacSystemFont, sans-serif';
const MONO =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

function classicTheme(
  id: string,
  name: string,
  palette: [string, string, string, string],
  variants: ThemePackage["variants"],
): ThemePackage {
  return {
    format: 1,
    id,
    name,
    kind: "classic",
    palette,
    variants,
    glass: null,
    type: { heading: SANS, body: SANS, mono: MONO },
    radius: 8,
    motion: { speed: 0, crossfadeMs: 140 },
    effects: {
      worker: { color: palette[3], character: "calm pulse" },
      needsYou: { color: "#eab308" },
      finished: { color: "#22c55e" },
      error: { color: "#ef4444" },
    },
    defaults: { intensity: 0, glass: 0, motion: 0 },
    scene: { kind: "none" },
    credit: null,
  };
}

export const MINERAL = classicTheme(
  "mineral",
  "Studio Dark",
  ["#161616", "#202020", "#c2c2c2", "#7aa2d4"],
  {
    dark: {
      canvas: "#161616",
      ink: "#c9c9c9",
      sidebar: "#1b1b1b",
      accent: "#7aa2d4",
      accentInk: "#11161d",
      selection: "#7aa2d4",
      error: "#e06c64",
      warning: "#e5b869",
      success: "#6bc98c",
    },
  },
);

export const MIST = classicTheme(
  "mist",
  "Studio Light",
  ["#ffffff", "#f9f9f9", "#333333", "#4b79b5"],
  {
    light: {
      canvas: "#ffffff",
      ink: "#333333",
      sidebar: "#f9f9f9",
      accent: "#4b79b5",
      accentInk: "#ffffff",
      selection: "#4b79b5",
      error: "#b83b36",
      warning: "#a86c1a",
      success: "#287a4f",
    },
  },
);

export const COBALT = classicTheme(
  "cobalt",
  "Midnight Slate",
  ["#11151d", "#161c26", "#cbd3de", "#6faee8"],
  {
    dark: {
      canvas: "#11151d",
      ink: "#c7d0dc",
      sidebar: "#161c26",
      accent: "#6faee8",
      accentInk: "#0e151f",
      selection: "#6faee8",
      error: "#e3726c",
      warning: "#e6b968",
      success: "#69c993",
    },
  },
);

export const SPRUCE = classicTheme(
  "spruce",
  "Nordic Pine",
  ["#121815", "#171f1b", "#c5cec8", "#6cc2a0"],
  {
    dark: {
      canvas: "#121815",
      ink: "#c5cec8",
      sidebar: "#171f1b",
      accent: "#6cc2a0",
      accentInk: "#0d1a14",
      selection: "#6cc2a0",
      error: "#e3746d",
      warning: "#e4b96a",
      success: "#6cc990",
    },
  },
);

export const ALABASTER = classicTheme(
  "alabaster",
  "Alabaster Steel",
  ["#f9fafb", "#f3f5f7", "#272f38", "#3a6ea5"],
  {
    light: {
      canvas: "#f9fafb",
      ink: "#272f38",
      sidebar: "#f3f5f7",
      accent: "#3a6ea5",
      accentInk: "#ffffff",
      selection: "#3a6ea5",
      error: "#b53835",
      warning: "#a66714",
      success: "#23784a",
    },
  },
);

export const SOLID_THEMES: readonly ThemePackage[] = [MINERAL, MIST, COBALT, SPRUCE, ALABASTER];
export const SOLID_THEME_IDS = ["mineral", "mist", "cobalt", "spruce", "alabaster"] as const;
export type SolidThemeId = (typeof SOLID_THEMES)[number]["id"];
