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
import type { ThemePackage } from "./schema";

export type ThemeSource = "builtin";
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

export function isBuiltinTheme(id: string): boolean {
  return BUILTIN_MAP.has(canonicalThemeId(id));
}

export function isSceneTheme(id: string): boolean {
  return SCENE_ID_SET.has(canonicalThemeId(id));
}

export function getThemePackage(id: string): ThemePackage | null {
  return BUILTIN_MAP.get(canonicalThemeId(id)) ?? null;
}

export interface ThemeRegistry {
  list(): ThemeEntry[];
  get(id: string): ThemePackage | null;
  scenes(): ThemeEntry[];
  classics(): ThemeEntry[];
}

export const THEME_REGISTRY: ThemeRegistry = {
  list: () => BUILTIN_THEMES.map((theme) => ({ theme, source: "builtin" })),
  get: (id) => getThemePackage(id),
  scenes: () => SCENE_THEMES.map((theme) => ({ theme, source: "builtin" })),
  classics: () => SOLID_THEMES.map((theme) => ({ theme, source: "builtin" })),
};
