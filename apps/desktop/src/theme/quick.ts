import type { ThemeRegistry } from "./registry";
import type { ThemePackage } from "./schema";

export interface ThemeChoice {
  id: string;
  name: string;
  group: "scene" | "solid";
  theme: ThemePackage;
}

export function themeChoices(registry: ThemeRegistry): ThemeChoice[] {
  return [
    ...registry.scenes().map(({ theme }) => ({
      id: theme.id,
      name: theme.name,
      group: "scene" as const,
      theme,
    })),
    ...registry.classics().map(({ theme }) => ({
      id: theme.id,
      name: theme.name,
      group: "solid" as const,
      theme,
    })),
  ];
}

export function popoverGroups(
  choices: readonly ThemeChoice[],
): { label: "Live Scenes" | "Solid Themes"; choices: ThemeChoice[] }[] {
  return [
    { label: "Live Scenes", choices: choices.filter((each) => each.group === "scene") },
    { label: "Solid Themes", choices: choices.filter((each) => each.group === "solid") },
  ];
}

export const POPOVER_COLUMNS = 3;
export type GridKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown";

export function isGridKey(key: string): key is GridKey {
  return key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown";
}

export function gridMove(
  sizes: readonly number[],
  index: number,
  key: GridKey,
  columns: number = POPOVER_COLUMNS,
): number {
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (!total) return 0;
  if (key === "ArrowLeft") return Math.max(0, index - 1);
  if (key === "ArrowRight") return Math.min(total - 1, index + 1);
  const starts = sizes.map((_, at) => sizes.slice(0, at).reduce((sum, size) => sum + size, 0));
  const group = Math.max(
    0,
    sizes.findIndex((size, at) => index >= starts[at]! && index < starts[at]! + size),
  );
  const offset = index - starts[group]!;
  const size = sizes[group]!;
  const column = offset % columns;
  if (key === "ArrowDown") {
    if (offset + columns < size) return index + columns;
    if (Math.floor(offset / columns) < Math.floor((size - 1) / columns)) {
      return starts[group]! + size - 1;
    }
    const next = sizes.findIndex((each, at) => at > group && each > 0);
    return next < 0 ? index : starts[next]! + Math.min(column, sizes[next]! - 1);
  }
  if (offset - columns >= 0) return index - columns;
  let before = -1;
  for (let at = group - 1; at >= 0; at -= 1) {
    if (sizes[at]! > 0) {
      before = at;
      break;
    }
  }
  if (before < 0) return index;
  const lastRow = Math.floor((sizes[before]! - 1) / columns) * columns;
  return starts[before]! + Math.min(lastRow + column, sizes[before]! - 1);
}
