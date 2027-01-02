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
export type TourPlaybackStatus = "idle" | "playing" | "paused" | "ended";

export type EmbedTheme = (typeof EMBED_THEME_IDS)[number];
export type EmbedScenario = (typeof EMBED_SCENARIO_IDS)[number];

export type EmbedCommand =
  | { type: "pitchfork:embed-theme"; theme: EmbedTheme }
  | { type: "pitchfork:embed-scenario"; scenario: EmbedScenario; autoplay?: boolean }
  | { type: "pitchfork:embed-play"; beat?: TourScenario }
  | { type: "pitchfork:embed-pause" }
  | { type: "pitchfork:embed-replay"; beat?: TourScenario };

export interface TourStatePayload {
  type: "pitchfork:tour-state";
  beat: TourScenario;
  status: TourPlaybackStatus;
  activeWorkers: number;
  stepLabel: string;
  beatProgress?: number;
}

export interface EmbedBridgeHandlers {
  onTheme: (theme: EmbedTheme) => void;
  onScenario: (scenario: EmbedScenario, opts?: { autoplay?: boolean }) => void | Promise<void>;
  onTourPlay?: (beat?: TourScenario) => void | Promise<void>;
  onTourPause?: () => void;
  onTourReplay?: (beat?: TourScenario) => void | Promise<void>;
  getTheme: () => ThemeId;
}

export interface EmbedBridge {
  destroy(): void;
  notifyReady(): void;
  notifyTourState(state: Omit<TourStatePayload, "type">): void;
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

function parseOptionalTourBeat(value: unknown): TourScenario | undefined {
  return typeof value === "string" && (TOUR_SCENARIO_IDS as readonly string[]).includes(value)
    ? (value as TourScenario)
    : undefined;
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) return false;
  }
  return true;
}

/** Parses only plain, supported command objects. Unknown fields or bad types are rejected. */
export function parseEmbedCommand(value: unknown): EmbedCommand | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const message = value as Record<string, unknown>;
  if (message.type === "pitchfork:embed-theme") {
    if (!hasOnlyKeys(message, ["type", "theme"])) return null;
    return typeof message.theme === "string" &&
      (EMBED_THEME_IDS as readonly string[]).includes(message.theme)
      ? { type: "pitchfork:embed-theme", theme: message.theme as EmbedTheme }
      : null;
  }
  if (message.type === "pitchfork:embed-scenario") {
    if (!hasOnlyKeys(message, ["type", "scenario", "autoplay"])) return null;
    if (
      typeof message.scenario !== "string" ||
      !(EMBED_SCENARIO_IDS as readonly string[]).includes(message.scenario)
    ) {
      return null;
    }
    if (message.autoplay !== undefined && typeof message.autoplay !== "boolean") return null;
    const cmd: EmbedCommand = {
      type: "pitchfork:embed-scenario",
      scenario: message.scenario as EmbedScenario,
    };
    if (message.autoplay !== undefined) cmd.autoplay = message.autoplay;
    return cmd;
  }
  if (message.type === "pitchfork:embed-play") {
    if (!hasOnlyKeys(message, ["type", "beat"])) return null;
    const beat = parseOptionalTourBeat(message.beat);
    if (message.beat !== undefined && !beat) return null;
    return beat ? { type: "pitchfork:embed-play", beat } : { type: "pitchfork:embed-play" };
  }
  if (message.type === "pitchfork:embed-pause") {
    if (!hasOnlyKeys(message, ["type"])) return null;
    return { type: "pitchfork:embed-pause" };
  }
  if (message.type === "pitchfork:embed-replay") {
    if (!hasOnlyKeys(message, ["type", "beat"])) return null;
    const beat = parseOptionalTourBeat(message.beat);
    if (message.beat !== undefined && !beat) return null;
    return beat ? { type: "pitchfork:embed-replay", beat } : { type: "pitchfork:embed-replay" };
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

function safeCall(fn: (() => void | Promise<void>) | undefined) {
  if (!fn) return;
  try {
    void Promise.resolve(fn()).catch(() => {
      // A failed showcase action must not produce an unhandled rejection in the host page.
    });
  } catch {
    // Malformed or unavailable app state is inert to the embedded host.
  }
}

export function mountEmbedBridge(handlers: EmbedBridgeHandlers): EmbedBridge {
  if (!hasWindow()) {
    return {
      destroy() {},
      notifyReady() {},
      notifyTourState() {},
    };
  }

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
    if (command.type === "pitchfork:embed-scenario") {
      safeCall(() =>
        command.autoplay !== undefined
          ? handlers.onScenario(command.scenario, { autoplay: command.autoplay })
          : handlers.onScenario(command.scenario),
      );
      return;
    }
    if (command.type === "pitchfork:embed-play") {
      safeCall(() => handlers.onTourPlay?.(command.beat));
      return;
    }
    if (command.type === "pitchfork:embed-pause") {
      handlers.onTourPause?.();
      return;
    }
    if (command.type === "pitchfork:embed-replay") {
      safeCall(() => handlers.onTourReplay?.(command.beat));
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
    notifyTourState(state) {
      if (disposed || window.parent === window) return;
      const payload: TourStatePayload = {
        type: "pitchfork:tour-state",
        beat: state.beat,
        status: state.status,
        activeWorkers: state.activeWorkers,
        stepLabel: state.stepLabel,
        ...(state.beatProgress !== undefined ? { beatProgress: state.beatProgress } : {}),
      };
      window.parent.postMessage(payload, origin);
    },
  };
}
