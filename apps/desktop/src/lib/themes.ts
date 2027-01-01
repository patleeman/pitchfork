import { canonicalThemeId, getThemePackage, isSceneTheme, SCENE_THEMES } from "../theme/registry";
import type { Mode } from "../theme/schema";
import type { ThemeId } from "./prefs";

export interface ThemeInfo {
  id: ThemeId;
  name: string;
  mode: Mode;
  kind: "solid" | "scene";
  blurb: string;
  /** Preview swatch colours: background, side rail, text bar, accent, line. */
  swatch: { bg: string; side: string; bar: string; acc: string; line: string };
}

export const SOLID_THEME_INFOS: readonly ThemeInfo[] = [
  {
    id: "mineral",
    name: "Studio Dark",
    mode: "dark",
    kind: "solid",
    blurb: "Achromatic charcoal, calm paper-blue accent",
    swatch: {
      bg: "oklch(0.195 0 0)",
      side: "oklch(0.22 0 0)",
      bar: "oklch(0.81 0 0)",
      acc: "oklch(0.72 0.09 250)",
      line: "oklch(0.31 0 0)",
    },
  },
  {
    id: "mist",
    name: "Studio Light",
    mode: "light",
    kind: "solid",
    blurb: "Pure paper canvas, crisp graphite ink",
    swatch: {
      bg: "oklch(1 0 0)",
      side: "oklch(0.985 0 0)",
      bar: "oklch(0.3211 0 0)",
      acc: "oklch(0.55 0.1 250)",
      line: "oklch(0.9 0 0)",
    },
  },
  {
    id: "cobalt",
    name: "Midnight Slate",
    mode: "dark",
    kind: "solid",
    blurb: "Cool obsidian tint, glacier blue accent",
    swatch: {
      bg: "oklch(0.185 0.018 258)",
      side: "oklch(0.21 0.018 258)",
      bar: "oklch(0.83 0.01 248)",
      acc: "oklch(0.75 0.11 235)",
      line: "oklch(0.3 0.018 258)",
    },
  },
  {
    id: "spruce",
    name: "Nordic Pine",
    mode: "dark",
    kind: "solid",
    blurb: "Pine charcoal tint, muted sage accent",
    swatch: {
      bg: "oklch(0.19 0.014 168)",
      side: "oklch(0.215 0.014 168)",
      bar: "oklch(0.82 0.008 160)",
      acc: "oklch(0.75 0.11 162)",
      line: "oklch(0.305 0.014 168)",
    },
  },
  {
    id: "alabaster",
    name: "Alabaster Steel",
    mode: "light",
    kind: "solid",
    blurb: "Architectural daylight, cool steel ink",
    swatch: {
      bg: "oklch(0.985 0.003 245)",
      side: "oklch(0.968 0.004 245)",
      bar: "oklch(0.28 0.012 248)",
      acc: "oklch(0.49 0.11 248)",
      line: "oklch(0.9 0.005 245)",
    },
  },
];

// Keep THEMES as the 5 classic solid themes for backward compatibility with existing callers/tests.
export const THEMES: readonly ThemeInfo[] = SOLID_THEME_INFOS;

export const SCENE_THEME_INFOS: readonly ThemeInfo[] = SCENE_THEMES.map((pkg) => {
  const variant = pkg.variants.dark ?? pkg.variants.light!;
  const mode: Mode = pkg.variants.dark ? "dark" : "light";
  return {
    id: pkg.id as ThemeId,
    name: pkg.name,
    mode,
    kind: "scene",
    blurb: "Live WebGL scene with frosted glass shell",
    swatch: {
      bg: pkg.palette[0],
      side: variant.sidebar,
      bar: variant.ink,
      acc: pkg.palette[1],
      line: pkg.palette[2],
    },
  };
});

export const ALL_THEMES: readonly ThemeInfo[] = [...SCENE_THEME_INFOS, ...SOLID_THEME_INFOS];

export function normalizeThemeId(id: string | null | undefined): ThemeId {
  if (!id) return "mineral";
  const canon = canonicalThemeId(id);
  return getThemePackage(canon) ? (canon as ThemeId) : "mineral";
}

export function themeInfo(id: string): ThemeInfo {
  const canon = normalizeThemeId(id);
  return ALL_THEMES.find((t) => t.id === canon) ?? (SOLID_THEME_INFOS[0] as ThemeInfo);
}

export function applyTheme(id: ThemeId, modeOverride?: Mode): void {
  const canon = normalizeThemeId(id);
  const pkg = getThemePackage(canon);
  const info = themeInfo(canon);
  const root = document.documentElement;
  const resolvedMode: Mode =
    pkg && modeOverride && pkg.variants[modeOverride] ? modeOverride : info.mode;
  root.dataset.theme = canon;
  root.dataset.mode = resolvedMode;
  root.classList.toggle("dark", resolvedMode === "dark");
  root.classList.toggle("light", resolvedMode === "light");
  if (!isSceneTheme(canon)) {
    root.removeAttribute("data-pf-glass");
    root.removeAttribute("data-pf-scene");
    root.removeAttribute("data-pf-effects");
    root.removeAttribute("data-pf-still");
    root.removeAttribute("data-pf-crossfade");
    root.removeAttribute("data-pf-heading-weight");
  }
}
