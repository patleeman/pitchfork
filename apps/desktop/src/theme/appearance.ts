import { canonicalThemeId, getThemePackage } from "./registry";
import type { Mode, ThemePackage } from "./schema";

export const EFFECTS = ["workers", "finished", "needsYou", "error"] as const;
export type EffectSwitch = (typeof EFFECTS)[number];

export interface AppearanceEffects {
  workers: boolean;
  finished: boolean;
  needsYou: boolean;
  error: boolean;
}

export interface Appearance {
  themeId: string;
  mode?: Mode;
  intensity: number;
  glass: number;
  motion: number;
  effects: AppearanceEffects;
}

export function defaultEffects(theme: Pick<ThemePackage, "kind">): AppearanceEffects {
  const scene = theme.kind === "scene";
  return { workers: scene, finished: scene, needsYou: true, error: scene };
}

export function defaultAppearance(
  theme: Pick<ThemePackage, "id" | "defaults" | "kind">,
  mode?: Mode,
): Appearance {
  return {
    themeId: theme.id,
    ...(mode ? { mode } : {}),
    intensity: theme.defaults.intensity,
    glass: theme.defaults.glass,
    motion: theme.defaults.motion,
    effects: defaultEffects(theme),
  };
}

export function withTheme(
  current: Appearance | null,
  theme: Pick<ThemePackage, "id" | "defaults" | "kind">,
): Appearance {
  const fresh = defaultAppearance(theme, current?.mode);
  return current ? { ...fresh, effects: { ...current.effects } } : fresh;
}

export function normalizeAppearance(
  themeId: string,
  raw: Partial<Appearance> | null | undefined,
): Appearance {
  const theme = getThemePackage(canonicalThemeId(themeId)) ?? getThemePackage("mineral")!;
  const base = defaultAppearance(theme);
  const clamp = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.min(1, Math.max(0, Math.round(value * 100) / 100))
      : fallback;
  const mode: Mode | undefined =
    raw?.mode === "dark" || raw?.mode === "light" ? raw.mode : undefined;
  return {
    themeId: theme.id,
    ...(mode ? { mode } : {}),
    intensity: clamp(raw?.intensity, base.intensity),
    glass: clamp(raw?.glass, base.glass),
    motion: clamp(raw?.motion, base.motion),
    effects: {
      workers:
        typeof raw?.effects?.workers === "boolean" ? raw.effects.workers : base.effects.workers,
      finished:
        typeof raw?.effects?.finished === "boolean" ? raw.effects.finished : base.effects.finished,
      needsYou:
        typeof raw?.effects?.needsYou === "boolean" ? raw.effects.needsYou : base.effects.needsYou,
      error: typeof raw?.effects?.error === "boolean" ? raw.effects.error : base.effects.error,
    },
  };
}

export function themeHasBothModes(theme: Pick<ThemePackage, "variants">): boolean {
  return Boolean(theme.variants.dark && theme.variants.light);
}

/** Counterpart solid theme when toggling Dark/Light inside the Theme popover. */
export function solidCounterpart(themeId: string, targetMode: Mode): string {
  const id = canonicalThemeId(themeId);
  if (targetMode === "light") {
    if (id === "cobalt") return "alabaster";
    if (id === "mineral" || id === "spruce") return "mist";
    return id;
  }
  if (id === "alabaster") return "cobalt";
  if (id === "mist") return "mineral";
  return id;
}
