import type { ThemeId } from "./prefs";
import { applyTheme, normalizeThemeId, themeInfo } from "./themes";

export const EMBED_THEME_IDS = ["mineral", "mist", "cobalt", "spruce", "alabaster"] as const;
export const EMBED_SCENARIO_IDS = [
  "main",
  "fork-worker",
  "page",
  "design",
  "wiki",
  "attention",
  "tour-fork",
  "tour-wiki",
  "tour-monologue",
] as const;

export const TOUR_SCENARIO_IDS = ["tour-fork", "tour-wiki", "tour-monologue"] as const;
export type TourScenario = (typeof TOUR_SCENARIO_IDS)[number];

export type EmbedTheme = (typeof EMBED_THEME_IDS)[number];
export type EmbedScenario = (typeof EMBED_SCENARIO_IDS)[number];
export type EmbedCommand =
  | { type: "pitchfork:embed-theme"; theme: EmbedTheme }
  | { type: "pitchfork:embed-scenario"; scenario: EmbedScenario };

export interface EmbedBridgeHandlers {
  onTheme: (theme: EmbedTheme) => void;
  onScenario: (scenario: EmbedScenario) => void | Promise<void>;
  getTheme: () => ThemeId;
}

export interface EmbedBridge {
  destroy(): void;
  notifyReady(): void;
}

function hasWindow(): boolean {
  return typeof window !== "undefined" && typeof window.location?.search === "string";
}

export function isEmbedRequest(
  search: string = hasWindow() ? window.location.search : "",
): boolean {
  try {
    return new URLSearchParams(search).get("embed") === "1";
  } catch {
    return false;
  }
}

export function wantsDemoMode(search: string): boolean {
  try {
    const params = new URLSearchParams(search);
    return params.get("demo") === "1" || params.get("embed") === "1";
  } catch {
    return false;
  }
}

export function wantsTourMode(search: string = hasWindow() ? window.location.search : ""): boolean {
  try {
    const params = new URLSearchParams(search);
    return params.get("embed") === "1" && params.get("tour") === "1";
  } catch {
    return false;
  }
}

export function embedThemeFromSearch(search: string): EmbedTheme | null {
  try {
    const params = new URLSearchParams(search);
    if (params.get("embed") !== "1") return null;
    const raw = params.get("theme");
    return raw && (EMBED_THEME_IDS as readonly string[]).includes(raw)
      ? (normalizeThemeId(raw) as EmbedTheme)
      : null;
  } catch {
    return null;
  }
}

export function isTourScenario(scenario: EmbedScenario): scenario is TourScenario {
  return (TOUR_SCENARIO_IDS as readonly string[]).includes(scenario);
}

/** Ensures tour-* scenarios only run when launched explicitly with `?embed=1&tour=1`. */
export function canRunEmbedScenario(scenario: EmbedScenario, tourMode: boolean): boolean {
  return isTourScenario(scenario) ? tourMode : true;
}

/** Parses only plain, supported command objects. Unknown data never reaches app actions. */
export function parseEmbedCommand(value: unknown): EmbedCommand | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const message = value as Record<string, unknown>;
  if (message.type === "pitchfork:embed-theme") {
    return typeof message.theme === "string" &&
      (EMBED_THEME_IDS as readonly string[]).includes(message.theme)
      ? { type: "pitchfork:embed-theme", theme: message.theme as EmbedTheme }
      : null;
  }
  if (message.type === "pitchfork:embed-scenario") {
    return typeof message.scenario === "string" &&
      (EMBED_SCENARIO_IDS as readonly string[]).includes(message.scenario)
      ? { type: "pitchfork:embed-scenario", scenario: message.scenario as EmbedScenario }
      : null;
  }
  return null;
}

/** Applies the URL theme before React mounts and before the first browser paint. */
export function applyEmbedThemeFromUrl(search: string): boolean {
  const theme = embedThemeFromSearch(search);
  if (!theme) return false;
  applyTheme(theme, themeInfo(theme).mode);
  return true;
}

export function mountEmbedBridge(handlers: EmbedBridgeHandlers): EmbedBridge {
  if (!hasWindow()) return { destroy() {}, notifyReady() {} };

  let disposed = false;
  let readyFrame: number | null = null;
  const origin = window.location.origin;
  const onMessage = (event: MessageEvent) => {
    if (window.parent === window || event.source !== window.parent) return;
    if (event.origin !== window.location.origin) return;
    const command = parseEmbedCommand(event.data);
    if (!command) return;
    if (command.type === "pitchfork:embed-theme") {
      handlers.onTheme(command.theme);
      return;
    }
    try {
      void Promise.resolve(handlers.onScenario(command.scenario)).catch(() => {
        // A failed showcase action must not produce an unhandled rejection in the host page.
      });
    } catch {
      // Malformed or unavailable app state is inert to the embedded host.
    }
  };

  window.addEventListener("message", onMessage);
  return {
    destroy() {
      disposed = true;
      if (readyFrame !== null) cancelAnimationFrame(readyFrame);
      window.removeEventListener("message", onMessage);
    },
    notifyReady() {
      if (disposed || readyFrame !== null) return;
      readyFrame = requestAnimationFrame(() => {
        readyFrame = null;
        if (disposed) return;
        window.parent.postMessage(
          { type: "pitchfork:embed-ready", theme: normalizeThemeId(handlers.getTheme()) },
          origin,
        );
      });
    },
  };
}
