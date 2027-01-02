import type { ExtensionThemePack, ExtensionThemeVariantTokens } from "@pitchfork/core";
import { AURORA_FJORD } from "./builtin/aurora-fjord";
import { SOLID_THEMES } from "./builtin/classic";
import { DATA_CITY } from "./builtin/data-city";
import { DEEP_SEA } from "./builtin/deep-sea";
import { EVENT_HORIZON } from "./builtin/event-horizon";
import { FOREST } from "./builtin/forest";
import { GRID } from "./builtin/grid";
import { KYOTO_GARDEN } from "./builtin/kyoto-garden";
import { MIAMI } from "./builtin/miami";
import { TONIGHTS_SKY } from "./builtin/tonights-sky";
import { parseThemePackage, type ThemePackage } from "./schema";

export type ThemeSource = "builtin" | "extension";
export interface ThemeEntry {
  theme: ThemePackage;
  source: ThemeSource;
}

export const SCENE_THEMES: readonly ThemePackage[] = [
  MIAMI,
  EVENT_HORIZON,
  GRID,
  KYOTO_GARDEN,
  FOREST,
  AURORA_FJORD,
  TONIGHTS_SKY,
  DATA_CITY,
  DEEP_SEA,
];

export const BUILTIN_THEMES: readonly ThemePackage[] = [...SCENE_THEMES, ...SOLID_THEMES];
export const DEFAULT_THEME_ID = "mineral";

export const THEME_ALIASES: Readonly<Record<string, string>> = {
  "cabin-aurora": "aurora-fjord",
  "zen-garden": "kyoto-garden",
  miami: "miami-1985",
};

export function canonicalThemeId(id: string): string {
  return THEME_ALIASES[id] ?? id;
}

const BUILTIN_MAP = new Map(BUILTIN_THEMES.map((theme) => [theme.id, theme]));
const SCENE_ID_SET = new Set(SCENE_THEMES.map((theme) => theme.id));
const EXTENSION_THEME_MAP = new Map<string, ThemePackage>();

const EXT_SANS = '"Inter Variable", Inter, -apple-system, BlinkMacSystemFont, sans-serif';
const EXT_MONO =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

function toThemeVariant(
  tokens: ExtensionThemeVariantTokens,
  mode: "light" | "dark",
): NonNullable<ThemePackage["variants"]["dark"]> {
  return {
    canvas: tokens.canvas,
    ink: tokens.ink,
    sidebar: tokens.surface,
    accent: tokens.accent,
    accentInk: tokens.accentInk,
    selection: tokens.selection ?? tokens.accent,
    error: tokens.error ?? (mode === "dark" ? "#e06c64" : "#b83b36"),
    warning: tokens.warning ?? (mode === "dark" ? "#e5b869" : "#a86c1a"),
    success: tokens.success ?? (mode === "dark" ? "#6bc98c" : "#287a4f"),
  };
}

/**
 * Registers validated dynamic extension theme packs (`source: "extension"`).
 * Built-in theme IDs can never be overridden by an extension theme.
 */
export function syncExtensionThemes(packs: readonly ExtensionThemePack[]): number {
  EXTENSION_THEME_MAP.clear();
  for (const pack of packs) {
    if (!pack?.fullId || BUILTIN_MAP.has(pack.fullId)) continue;
    const primary = pack.variants.dark ?? pack.variants.light;
    if (!primary) continue;
    const candidate = {
      format: 1 as const,
      id: pack.fullId,
      name: pack.name.slice(0, 40),
      kind: "classic" as const,
      palette: [primary.canvas, primary.surface, primary.ink, primary.accent] as [
        string,
        string,
        string,
        string,
      ],
      variants: {
        ...(pack.variants.light ? { light: toThemeVariant(pack.variants.light, "light") } : {}),
        ...(pack.variants.dark ? { dark: toThemeVariant(pack.variants.dark, "dark") } : {}),
      },
      glass: null,
      type: { heading: EXT_SANS, body: EXT_SANS, mono: EXT_MONO },
      radius: 8,
      motion: { speed: 0, crossfadeMs: 140 },
      effects: {
        worker: { color: primary.accent, character: "calm pulse" },
        needsYou: { color: primary.warning ?? "#eab308" },
        finished: { color: primary.success ?? "#22c55e" },
        error: { color: primary.error ?? "#ef4444" },
      },
      defaults: { intensity: 0, glass: 0, motion: 0 },
      scene: { kind: "none" as const },
      credit: null,
    };
    const parsed = parseThemePackage(candidate);
    if (parsed.ok) {
      EXTENSION_THEME_MAP.set(parsed.theme.id, parsed.theme);
    }
  }
  return EXTENSION_THEME_MAP.size;
}

export function isBuiltinTheme(id: string): boolean {
  return BUILTIN_MAP.has(canonicalThemeId(id));
}

export function isSceneTheme(id: string): boolean {
  return SCENE_ID_SET.has(canonicalThemeId(id));
}

export function getThemePackage(id: string): ThemePackage | null {
  const canonical = canonicalThemeId(id);
  return BUILTIN_MAP.get(canonical) ?? EXTENSION_THEME_MAP.get(canonical) ?? null;
}

export interface ThemeRegistry {
  list(): ThemeEntry[];
  get(id: string): ThemePackage | null;
  scenes(): ThemeEntry[];
  classics(): ThemeEntry[];
}

export const THEME_REGISTRY: ThemeRegistry = {
  list: () => [
    ...BUILTIN_THEMES.map((theme) => ({ theme, source: "builtin" as const })),
    ...Array.from(EXTENSION_THEME_MAP.values(), (theme) => ({
      theme,
      source: "extension" as const,
    })),
  ],
  get: (id) => getThemePackage(id),
  scenes: () => SCENE_THEMES.map((theme) => ({ theme, source: "builtin" as const })),
  classics: () => [
    ...SOLID_THEMES.map((theme) => ({ theme, source: "builtin" as const })),
    ...Array.from(EXTENSION_THEME_MAP.values(), (theme) => ({
      theme,
      source: "extension" as const,
    })),
  ],
};
