import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { revertPopoverPreview, ThemePopoverTrigger } from "../src/components/ThemePopover";
import { ui } from "../src/lib/app";
import { ALL_THEMES, normalizeThemeId, themeInfo } from "../src/lib/themes";
import {
  defaultAppearance,
  normalizeAppearance,
  solidCounterpart,
  themeHasBothModes,
} from "../src/theme/appearance";
import { checkTheme } from "../src/theme/checks";
import { ThemeEngine } from "../src/theme/engine";
import { BUNDLED_FONTS, bundledFontsFor } from "../src/theme/fonts";
import { FADE_STEP_MS, FADE_STEPS, kyotoDriver } from "../src/theme/kyoto/driver";
import { LIGHT_MIN_DAY, readGarden } from "../src/theme/kyoto/scene";
import { resolveLook } from "../src/theme/look";
import { gridMove } from "../src/theme/quick";
import {
  BUILTIN_THEMES,
  canonicalThemeId,
  SCENE_THEMES,
  THEME_REGISTRY,
} from "../src/theme/registry";
import { cardSlots, openRect } from "../src/theme/scene/layout";
import { parseThemePackage } from "../src/theme/schema";
import { derivePitchforkSignals, needsYou, sceneEvents } from "../src/theme/signals";
import { lookTokens } from "../src/theme/tokens";
import { nightSky } from "../src/theme/tonight/ephemeris";
import { fallbackPlace } from "../src/theme/tonight/place";

describe("BB Studio WebGL scene theme port", () => {
  it("registers all 9 live scenes and preserves all 5 Pitchfork solid themes", () => {
    expect(SCENE_THEMES.map((t) => t.id)).toEqual([
      "miami-1985",
      "event-horizon",
      "grid",
      "kyoto-garden",
      "forest",
      "aurora-fjord",
      "tonights-sky",
      "data-city",
      "deep-sea",
    ]);
    expect(THEME_REGISTRY.classics().map((e) => e.theme.id)).toEqual([
      "mineral",
      "mist",
      "cobalt",
      "spruce",
      "alabaster",
    ]);
    expect(BUILTIN_THEMES).toHaveLength(14);
    expect(ALL_THEMES).toHaveLength(14);
    expect(canonicalThemeId("cabin-aurora")).toBe("aurora-fjord");
    expect(canonicalThemeId("zen-garden")).toBe("kyoto-garden");
    expect(canonicalThemeId("miami")).toBe("miami-1985");
    expect(normalizeThemeId("unknown-legacy-id")).toBe("mineral");
    expect(themeInfo("mineral").kind).toBe("solid");
    expect(themeInfo("miami-1985").kind).toBe("scene");
  });

  it("passes schema, shader shape, and WCAG contrast checks on every built-in theme", () => {
    for (const theme of BUILTIN_THEMES) {
      const parsed = parseThemePackage(theme);
      expect(parsed.ok, `${theme.id}: ${parsed.ok ? "" : parsed.errors.join("; ")}`).toBe(true);
      const report = checkTheme(theme);
      const failed = report.results.filter((line) => !line.pass);
      expect(failed, `${theme.id}: ${JSON.stringify(failed)}`).toEqual([]);
    }
  });

  it("bundles Jost variable font for Miami 1985", () => {
    expect(BUNDLED_FONTS.some((f) => f.family === "Jost")).toBe(true);
    const miami = THEME_REGISTRY.get("miami-1985")!;
    expect(bundledFontsFor([miami.type.heading]).map((f) => f.family)).toContain("Jost");
  });

  it("emits Pitchfork Tailwind v4 glass tokens and supports dark/light dual-mode scenes", () => {
    const kyoto = THEME_REGISTRY.get("kyoto-garden")!;
    expect(themeHasBothModes(kyoto)).toBe(true);
    const dark = resolveLook(kyoto, normalizeAppearance("kyoto-garden", { mode: "dark" }), "dark");
    const light = resolveLook(
      kyoto,
      normalizeAppearance("kyoto-garden", { mode: "light" }),
      "light",
    );
    const darkTokens = lookTokens(dark);
    const lightTokens = lookTokens(light);
    expect(darkTokens["--pf-glass-sidebar"]).toContain("color-mix");
    expect(darkTokens["--pf-glass-transcript"]).toContain("color-mix");
    expect(darkTokens["--pf-glass-composer"]).toContain("color-mix");
    expect(darkTokens["--pf-glass-hud"]).toContain("color-mix");
    expect(lightTokens["--background"]).not.toBe(darkTokens["--background"]);
    expect(solidCounterpart("mineral", "light")).toBe("mist");
    expect(solidCounterpart("alabaster", "dark")).toBe("cobalt");
  });

  it("derives worker slots, needsYou pulse, and completion/error ripples from Pitchfork state", () => {
    const first = derivePitchforkSignals({
      scopeId: "main",
      threads: {
        thr_a: { id: "thr_a", status: "running", interactive: false },
        thr_b: { id: "thr_b", status: "working", interactive: false },
        thr_interactive: { id: "thr_interactive", status: "running", interactive: true },
      },
      pendingApprovalCount: 1,
      mainStreaming: true,
    });
    expect(first.workers.map((w) => w.threadId)).toEqual(["thr_a", "thr_b"]);
    expect(needsYou(first)).toBe(true);

    const second = derivePitchforkSignals({
      scopeId: "main",
      threads: {
        thr_a: { id: "thr_a", status: "landed", interactive: false },
        thr_b: { id: "thr_b", status: "failed", interactive: false },
      },
      pendingApprovalCount: 0,
      mainStreaming: false,
      previousRunningIds: new Set(["thr_a", "thr_b"]),
    });
    expect(needsYou(second)).toBe(false);
    const events = sceneEvents(first, second);
    expect(events.some((e) => e.threadId === "thr_a" && e.kind === "finished")).toBe(true);
    expect(events.some((e) => e.threadId === "thr_b" && e.kind === "error")).toBe(true);
    expect(events.some((e) => e.threadId === "main" && e.kind === "finished")).toBe(true);
  });

  it("tracks left rail, main, and workbench rects in cardSlots and computes open area", () => {
    const layout = {
      width: 1440,
      height: 900,
      sidebar: 234,
      rail: { left: 10, top: 10, right: 234, bottom: 890 },
      main: { left: 244, top: 10, right: 900, bottom: 890 },
      panel: { left: 910, top: 10, right: 1430, bottom: 890 },
    };
    const [rail, main, panel] = cardSlots(layout);
    expect(rail?.right).toBe(234);
    expect(main?.left).toBe(244);
    expect(panel?.left).toBe(910);
    // Tightly tiled panes have no huge open gutter.
    expect(openRect(layout)).toBeNull();
  });

  it("supports keyboard grid navigation and offline Tonight's Sky ephemeris", () => {
    expect(gridMove([9, 5], 0, "ArrowRight")).toBe(1);
    expect(gridMove([9, 5], 0, "ArrowDown")).toBe(3);
    expect(gridMove([9, 5], 7, "ArrowDown")).toBe(10);
    expect(gridMove([9, 5], 10, "ArrowUp")).toBe(7);

    const place = fallbackPlace(-300);
    const sky = nightSky(new Date("2026-12-31T23:00:00Z"), place);
    expect(sky.planets.length).toBeGreaterThanOrEqual(5);
    expect(typeof sky.moon.phase).toBe("number");
    expect(sky.rotation.length).toBe(9);
  });

  it("renders the consistent SwatchBook theme icon across dark, light, and live scene themes", () => {
    const prev = ui.get();
    const cases = [
      { theme: "mineral" as const, appearance: { mode: "dark" as const } },
      { theme: "mist" as const, appearance: { mode: "light" as const } },
      { theme: "kyoto-garden" as const, appearance: { mode: "light" as const } },
      { theme: "aurora-fjord" as const, appearance: { mode: "dark" as const } },
    ];
    try {
      for (const c of cases) {
        ui.set({ theme: c.theme, appearance: c.appearance });
        const html = renderToStaticMarkup(createElement(ThemePopoverTrigger));
        expect(html, `${c.theme} (${c.appearance.mode})`).toContain("lucide-swatch-book");
        expect(html).not.toContain("lucide-moon");
        expect(html).not.toContain("lucide-sun");
        expect(html).not.toContain("lucide-palette");
        expect(html).toContain('data-pf-theme-trigger=""');
        expect(html).toContain('aria-label="Theme &amp; Appearance"');
        expect(html).toContain("size-7");
        expect(html).toContain('stroke-width="1.7"');
      }
    } finally {
      ui.set({ theme: prev.theme, appearance: prev.appearance });
    }
  });

  it("reverts hover preview back to updated mode snapshot on Escape", () => {
    let appliedTheme = "mineral";
    let appliedMode: string | undefined = "dark";
    let previewCleared = false;

    // User opened popover on dark, toggled Light (updates snapshot), hovered Miami, then pressed Escape.
    const snapshot = { theme: "mist" as const, appearance: { mode: "light" as const } };
    revertPopoverPreview(
      snapshot,
      (t, a) => {
        appliedTheme = t;
        appliedMode = a?.mode;
      },
      () => {
        previewCleared = true;
      },
    );
    expect(previewCleared).toBe(true);
    expect(appliedTheme).toBe("mist");
    expect(appliedMode).toBe("light");
  });

  it("keeps theme-init.js aligned with miami alias and dark-only forest metadata", () => {
    const initScript = readFileSync(new URL("../public/theme-init.js", import.meta.url), "utf8");
    expect(initScript).toContain('miami: "miami-1985"');
    expect(initScript).not.toMatch(/dualScenes\s*=\s*\{[^}]*forest/);
    const forest = THEME_REGISTRY.get("forest")!;
    expect(themeHasBothModes(forest)).toBe(false);
  });

  it("filters sealed historical threads out of scene signals while emitting atomic transition ripples", () => {
    const signals = derivePitchforkSignals({
      scopeId: "main",
      threads: {
        thr_discarded: { id: "thr_discarded", status: "discarded", sealedAt: "2026-01-01" },
        thr_landed: { id: "thr_landed", status: "landed", sealedAt: "2026-01-02" },
        thr_completed: { id: "thr_completed", status: "completed", sealedAt: "2026-01-03" },
        thr_failed_old: { id: "thr_failed_old", status: "failed", sealedAt: "2026-01-04" },
        thr_unsealed_landed: { id: "thr_unsealed_landed", status: "landed" },
        thr_unsealed_completed: { id: "thr_unsealed_completed", status: "completed" },
        thr_running: { id: "thr_running", status: "running", interactive: false },
      },
      pendingApprovalCount: 0,
      mainStreaming: false,
      previousRunningIds: new Set(["thr_running"]),
    });
    expect(signals.workers.map((w) => w.threadId)).toEqual(["thr_running"]);

    // When a running worker atomically seals into failed, it emits an error ripple once.
    const transitioned = derivePitchforkSignals({
      scopeId: "main",
      threads: {
        thr_discarded: { id: "thr_discarded", status: "discarded", sealedAt: "2026-01-01" },
        thr_running: { id: "thr_running", status: "failed", sealedAt: "2026-01-05" },
      },
      pendingApprovalCount: 0,
      mainStreaming: false,
      previousRunningIds: new Set(["thr_running"]),
    });
    expect(sceneEvents(signals, transitioned)).toMatchObject([
      { threadId: "thr_running", kind: "error" },
    ]);

    // On the next tick it is no longer in previousRunningIds and drops out completely.
    const settled = derivePitchforkSignals({
      scopeId: "main",
      threads: {
        thr_discarded: { id: "thr_discarded", status: "discarded", sealedAt: "2026-01-01" },
        thr_running: { id: "thr_running", status: "failed", sealedAt: "2026-01-05" },
      },
      pendingApprovalCount: 0,
      mainStreaming: false,
      previousRunningIds: new Set(),
    });
    expect(settled.workers).toEqual([]);
  });

  it("rejects out-of-range and non-numeric coordinates in demo weather city setter", async () => {
    const { createDemoBackend } = await import("../src/lib/demo");
    const demo = createDemoBackend();
    const send = (body: unknown) =>
      demo.transport.request({
        method: "POST",
        url: "http://127.0.0.1:4790/api/v1/theme/weather/city",
        headers: [["content-type", "application/json"]],
        body: JSON.stringify(body),
      });

    expect((await send({ name: "BadLat", latitude: 95, longitude: 10 })).status).toBe(400);
    expect((await send({ name: "BadLon", latitude: 10, longitude: -185 })).status).toBe(400);
    expect((await send({ name: "BadType", latitude: "35", longitude: 135 })).status).toBe(400);
    const ok = await send({
      name: "Springfield",
      country: "United States",
      latitude: 44.05,
      longitude: -123.02,
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body).place).toEqual({
      name: "Springfield, United States",
      latitude: 44.1,
      longitude: -123,
      source: "city",
    });
  });

  it("stores ThemeEngine in React state so SceneSignalsBridge connects immediately on startup", () => {
    const src = readFileSync(
      new URL("../src/components/SceneBackdrop.tsx", import.meta.url),
      "utf8",
    );
    expect(src).toContain("useState<ThemeEngine | null>(null)");
    expect(src).toContain("setEngine(created)");
    expect(src).toContain(
      "isSceneActive && engine ? <SceneSignalsBridge engine={engine} /> : null",
    );
    expect(src).not.toContain("engineRef.current");
  });

  it("bounds WebGL context allocations to at most 2 across 25 rapid theme switches", () => {
    let createdContexts = 0;
    const makeEl = () => ({
      id: "",
      textContent: "",
      getAttribute: () => "",
      setAttribute: () => undefined,
      removeAttribute: () => undefined,
      remove: () => undefined,
      appendChild: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      style: {
        opacity: "1",
        background: "",
        setProperty: () => undefined,
        removeProperty: () => undefined,
      },
      dataset: {} as Record<string, string>,
      classList: { toggle: () => undefined },
      ownerDocument: null as unknown as Document,
    });
    const head = { appendChild: () => undefined };
    const doc = {
      getElementById: () => null,
      createElement: () => makeEl(),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      head,
    } as unknown as Document;
    const root = { ...makeEl(), ownerDocument: doc } as unknown as HTMLElement;
    const host = { ...makeEl(), ownerDocument: doc } as unknown as HTMLElement;
    const fakeGl = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      LINK_STATUS: 4,
      ARRAY_BUFFER: 5,
      STATIC_DRAW: 6,
      createShader: () => ({}),
      shaderSource: () => undefined,
      compileShader: () => undefined,
      getShaderParameter: () => true,
      deleteShader: () => undefined,
      createProgram: () => ({}),
      attachShader: () => undefined,
      bindAttribLocation: () => undefined,
      linkProgram: () => undefined,
      getProgramParameter: () => true,
      deleteProgram: () => undefined,
      createBuffer: () => ({}),
      bindBuffer: () => undefined,
      bufferData: () => undefined,
      deleteBuffer: () => undefined,
      deleteTexture: () => undefined,
      getUniformLocation: () => null,
      getExtension: () => ({ loseContext: () => undefined }),
    } as unknown as WebGLRenderingContext;

    let now = 0;
    const engine = new ThemeEngine({
      root,
      host,
      createContext: () => {
        createdContexts += 1;
        return fakeGl;
      },
      requestFrame: () => 1,
      cancelFrame: () => undefined,
      now: () => ++now,
      size: () => ({ width: 1280, height: 800 }),
      drivers: {},
    });

    for (let i = 0; i < 25; i += 1) {
      const theme = SCENE_THEMES[i % SCENE_THEMES.length]!;
      engine.show(
        {
          key: `${theme.id}-${i}`,
          theme,
          appearance: defaultAppearance(theme),
        },
        "dark",
      );
    }
    expect(createdContexts).toBeLessThanOrEqual(2);
    engine.dispose();
  });

  it("preserves explicit light polarity on kyoto-garden after sunset while keeping auto mode circadian", async () => {
    // 2027-01-02T03:00:00Z is late night across US time zones (sun well below horizon).
    const nightMs = Date.parse("2027-01-02T03:00:00Z");
    const nightDate = new Date(nightMs);
    const autoReading = readGarden(nightDate, {
      place: { name: "Tokyo", latitude: 35.68, longitude: 139.69, source: "city" },
      weather: null,
    });
    // Midday Tokyo vs late-night NYC: pick coordinates where the sun is guaranteed down.
    const nyNightPlace = {
      name: "New York",
      latitude: 40.71,
      longitude: -74.01,
      source: "city" as const,
    };
    const nyAuto = readGarden(nightDate, { place: nyNightPlace, weather: null });
    expect(nyAuto.mode).toBe("dark");
    expect(autoReading.elevation).toBeDefined();

    // Explicit light override keeps garden lighting in daylight mode even at night.
    const nyForcedLight = readGarden(
      nightDate,
      { place: nyNightPlace, weather: null },
      { mode: "light" },
    );
    expect(nyForcedLight.mode).toBe("light");
    expect(nyForcedLight.uniforms.u_sky[0]).toBeGreaterThanOrEqual(LIGHT_MIN_DAY);

    const publishedModes: Array<string | undefined> = [];
    const modeListeners: Array<() => void> = [];
    const onModeUnsubscribe = vi.fn();
    const fadeTicks: Array<() => void> = [];
    let resolveSky!: () => void;
    const skyLoaded = new Promise<void>((resolve) => {
      resolveSky = resolve;
    });
    let nowMs = nightMs;
    let currentExplicitMode: "light" | "dark" | null = "light";
    const stopDriver = kyotoDriver({
      createCanvas: () => null,
      loadSky: () => {
        resolveSky();
        return Promise.resolve({ place: nyNightPlace, weather: null });
      },
      loadPreview: () => new Promise(() => undefined),
      now: () => nowMs,
      timeZone: () => "America/New_York",
      every: (ms, run) => {
        if (ms === FADE_STEP_MS) fadeTicks.push(run);
        return () => undefined;
      },
    })(
      (_uniforms, _layer, mode) => {
        publishedModes.push(mode);
      },
      {
        layout: () => null,
        onLayout: () => () => undefined,
        mode: () => currentExplicitMode,
        onMode: (run) => {
          modeListeners.push(run);
          return onModeUnsubscribe;
        },
      },
    );
    // Wait for the async sky fixture to settle so TZ (e.g. Asia/Tokyo) never races auto fallback.
    await skyLoaded;
    await Promise.resolve();
    await Promise.resolve();
    expect(publishedModes.at(-1)).toBe("light");

    // Switching back to auto mode lets the driver fade back to local nightfall.
    currentExplicitMode = null;
    for (const fn of modeListeners) fn();
    for (let i = 0; i < FADE_STEPS; i += 1) {
      nowMs += FADE_STEP_MS;
      for (const tick of fadeTicks) tick();
    }
    expect(publishedModes.at(-1)).toBe("dark");
    stopDriver();
    expect(onModeUnsubscribe).toHaveBeenCalledTimes(1);

    // Verify ThemeEngine never lets a dark scene driver override an explicit light preference.
    const makeEl = () => ({
      id: "",
      textContent: "",
      getAttribute: () => "",
      setAttribute: () => undefined,
      removeAttribute: () => undefined,
      remove: () => undefined,
      appendChild: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      style: {
        opacity: "1",
        background: "",
        setProperty: () => undefined,
        removeProperty: () => undefined,
      },
      dataset: {} as Record<string, string>,
      classList: { toggle: () => undefined },
      ownerDocument: null as unknown as Document,
    });
    const head = { appendChild: () => undefined };
    const doc = {
      getElementById: () => null,
      createElement: () => makeEl(),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      head,
    } as unknown as Document;
    const root = { ...makeEl(), ownerDocument: doc } as unknown as HTMLElement;
    const host = { ...makeEl(), ownerDocument: doc } as unknown as HTMLElement;
    const fakeGl = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      LINK_STATUS: 4,
      ARRAY_BUFFER: 5,
      STATIC_DRAW: 6,
      createShader: () => ({}),
      shaderSource: () => undefined,
      compileShader: () => undefined,
      getShaderParameter: () => true,
      deleteShader: () => undefined,
      createProgram: () => ({}),
      attachShader: () => undefined,
      bindAttribLocation: () => undefined,
      linkProgram: () => undefined,
      getProgramParameter: () => true,
      deleteProgram: () => undefined,
      createBuffer: () => ({}),
      bindBuffer: () => undefined,
      bufferData: () => undefined,
      deleteBuffer: () => undefined,
      deleteTexture: () => undefined,
      getUniformLocation: () => null,
      getExtension: () => ({ loseContext: () => undefined }),
    } as unknown as WebGLRenderingContext;

    let engineModeCb: (() => void) | null = null;
    const seenDriverModes: Array<string | null> = [];
    const engine = new ThemeEngine({
      root,
      host,
      createContext: () => fakeGl,
      requestFrame: () => 1,
      cancelFrame: () => undefined,
      now: () => 1,
      size: () => ({ width: 1280, height: 800 }),
      drivers: {
        "kyoto-garden": (publish, scene) => {
          seenDriverModes.push(scene?.mode?.() ?? null);
          engineModeCb = () => {
            seenDriverModes.push(scene?.mode?.() ?? null);
          };
          const stop = scene?.onMode?.(engineModeCb);
          // Simulate wall-clock driver publishing "dark" after sunset.
          publish({}, undefined, "dark");
          return () => stop?.();
        },
      },
    });
    const kyoto = THEME_REGISTRY.get("kyoto-garden")!;
    engine.show(
      {
        key: "kyoto:light",
        theme: kyoto,
        appearance: normalizeAppearance("kyoto-garden", { mode: "light" }),
      },
      "light",
    );
    expect(root.dataset.mode).toBe("light");
    expect(seenDriverModes).toEqual(["light"]);

    // When appearance.mode is omitted (auto), the driver's dark reading applies normally.
    engine.show(
      {
        key: "kyoto:auto",
        theme: kyoto,
        appearance: normalizeAppearance("kyoto-garden", {}),
      },
      "light",
    );
    expect(root.dataset.mode).toBe("dark");
    expect(seenDriverModes).toEqual(["light", null]);
    engine.dispose();
  });
});
