import { ChevronDown, ChevronRight, MapPin, RotateCcw, Search, Sparkles, X } from "lucide-react";
import { useEffect, useState } from "react";
import { resetThemeAppearance, setTheme, setThemeAppearance, ui } from "../lib/app";
import type { ThemeId } from "../lib/prefs";
import { useStore } from "../lib/store";
import { type EffectSwitch, normalizeAppearance, themeHasBothModes } from "../theme/appearance";
import type { CitySelection, PlaceSuggestion } from "../theme/data-client";
import { themeDataBridge } from "../theme/data-client";
import type { Sky } from "../theme/forest/sky";
import { themeOptionsChanged } from "../theme/options";
import { canonicalThemeId, getThemePackage, THEME_REGISTRY } from "../theme/registry";
import type { Mode } from "../theme/schema";
import { DEFAULT_VIEW, SKY_VIEWS, type SkyView, VIEW_NAMES } from "../theme/tonight/projection";
import { ActionButton, Row, SegmentedControl, Stack, Surface, Text } from "../ui";
import { ThemeGrid } from "./ThemePicker";
import { cn } from "./ui/utils";

const SLIDERS: readonly { key: "intensity" | "glass" | "motion"; label: string }[] = [
  { key: "intensity", label: "Intensity" },
  { key: "glass", label: "Glass opacity" },
  { key: "motion", label: "Motion" },
];

const SWITCHES: readonly { key: EffectSwitch; label: string }[] = [
  { key: "workers", label: "Workers in the scene" },
  { key: "finished", label: "Ripple when a turn finishes" },
  { key: "needsYou", label: "Pulse while waiting on me" },
  { key: "error", label: "Red ripple on an error" },
];

const MODE_OPTIONS = [
  { id: "dark", label: "Dark" },
  { id: "light", label: "Light" },
] as const;

const SKY_VIEW_OPTIONS = SKY_VIEWS.map((view) => ({
  id: view,
  label: VIEW_NAMES[view],
}));

function formatWeatherSummary(sky: Sky | null): string {
  if (!sky?.place) return "Using system time zone when live weather is available.";
  const where = sky.place.name;
  const w = sky.weather;
  if (!w) return `${where} · weather offline`;
  const temp = w.temperature !== null ? `${Math.round(w.temperature)}°C` : "";
  const label = w.kind === "clear" ? "Clear" : w.kind === "cloud" ? "Cloudy" : w.kind;
  return [where, label, temp].filter(Boolean).join(" · ");
}

function currentTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

function LocationWeatherControls({ themeName }: { themeName: string }) {
  const [sky, setSky] = useState<Sky | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PlaceSuggestion[]>([]);
  const [searching, setSearching] = useState(false);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    themeDataBridge()
      .loadWeather(currentTimeZone())
      .then(
        (res) => {
          if (active) setSky(res);
        },
        () => {
          // Offline or older daemon: keep quiet default copy.
        },
      );
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const clean = query.trim();
    if (clean.length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }
    let active = true;
    setSearching(true);
    const timer = setTimeout(() => {
      themeDataBridge()
        .searchCities(clean)
        .then(
          (list) => {
            if (active) {
              setResults(list);
              setSearching(false);
            }
          },
          () => {
            if (active) {
              setResults([]);
              setSearching(false);
            }
          },
        );
    }, 260);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query]);

  const chooseCity = async (selection: CitySelection) => {
    setSaving(true);
    setStatusMsg(null);
    try {
      const next = await themeDataBridge().setWeatherCity(selection);
      setSky(next);
      setQuery("");
      setResults([]);
      const displayName =
        selection === null ? null : typeof selection === "string" ? selection : selection.name;
      setStatusMsg(
        displayName ? `Location set to ${next.place?.name ?? displayName}` : "Reset to time zone",
      );
      themeOptionsChanged("tonights-sky");
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : "Could not update location");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Stack gap="sm" className="border-t border-border-seam pt-3">
      <Row justify="between" align="center" gap="sm">
        <Row gap="xs" align="center">
          <MapPin className="size-3.5 text-muted-foreground" strokeWidth={1.75} />
          <Text variant="secondary" tone="heading" className="font-medium">
            Location &amp; Weather
          </Text>
        </Row>
        <Text variant="micro" tone="subtle">
          {themeName}
        </Text>
      </Row>

      <Text variant="micro" tone="muted">
        {formatWeatherSummary(sky)}
      </Text>

      <div className="relative">
        <Row gap="xs" align="center">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-subtle-foreground" />
            <input
              type="text"
              aria-label="Search city for weather"
              placeholder="Search city (via Open-Meteo)…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && query.trim()) {
                  e.preventDefault();
                  void chooseCity(query.trim());
                }
              }}
              className="h-8 w-full rounded-[6px] border border-border bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
            />
          </div>
          {sky?.place?.source === "city" && (
            <ActionButton
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() => void chooseCity(null)}
            >
              <X className="size-3" />
              <span>Reset</span>
            </ActionButton>
          )}
        </Row>

        {results.length > 0 && (
          <div className="mt-1 overflow-hidden rounded-[6px] border border-border bg-popover shadow-md">
            {results.map((item) => (
              <button
                key={`${item.name}-${item.latitude}-${item.longitude}`}
                type="button"
                disabled={saving}
                onClick={() =>
                  void chooseCity({
                    name: item.name,
                    latitude: item.latitude,
                    longitude: item.longitude,
                    ...(item.admin1 ? { admin1: item.admin1 } : {}),
                    ...(item.country ? { country: item.country } : {}),
                  })
                }
                className="flex w-full cursor-pointer items-center justify-between px-3 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-state-hover"
              >
                <span className="truncate">{item.label}</span>
                <span className="ml-2 shrink-0 text-[11px] text-subtle-foreground tabular-nums">
                  {item.latitude.toFixed(1)}°, {item.longitude.toFixed(1)}°
                </span>
              </button>
            ))}
          </div>
        )}
        {searching && (
          <Text variant="micro" tone="subtle" className="mt-1 block">
            Searching cities…
          </Text>
        )}
      </div>

      {statusMsg && (
        <Text variant="micro" tone="muted">
          {statusMsg}
        </Text>
      )}
    </Stack>
  );
}

function TonightSkyControls() {
  const [view, setView] = useState<SkyView>(DEFAULT_VIEW);
  const [nightPreview, setNightPreview] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    const tz = (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
      } catch {
        return null;
      }
    })();
    themeDataBridge()
      .loadSky(tz)
      .then(
        (res) => {
          if (!active) return;
          setView(res.view);
          setNightPreview(res.previewAt !== null);
        },
        () => {
          // Offline or older daemon: keep defaults.
        },
      );
    return () => {
      active = false;
    };
  }, []);

  const updateSky = async (patch: { view?: SkyView; previewAt?: number | null }) => {
    setSaving(true);
    try {
      const next = await themeDataBridge().setSkyOptions(patch);
      setView(next.view);
      setNightPreview(next.previewAt !== null);
      themeOptionsChanged("tonights-sky");
    } finally {
      setSaving(false);
    }
  };

  const computeTonightTimestamp = (): number => {
    const d = new Date();
    d.setHours(22, 30, 0, 0);
    if (d.getTime() < Date.now() - 3 * 3_600_000) {
      d.setDate(d.getDate() + 1);
    }
    return d.getTime();
  };

  return (
    <Stack gap="sm" className="border-t border-border-seam pt-3">
      <Row gap="xs" align="center">
        <Sparkles className="size-3.5 text-muted-foreground" strokeWidth={1.75} />
        <Text variant="secondary" tone="heading" className="font-medium">
          Sky Options
        </Text>
      </Row>

      <Row justify="between" align="center" gap="md" wrap>
        <Text variant="muted" tone="muted">
          Direction
        </Text>
        <SegmentedControl
          ariaLabel="Tonight's Sky direction"
          items={SKY_VIEW_OPTIONS}
          value={view}
          onChange={(next) => {
            if (saving) return;
            setView(next);
            void updateSky({ view: next });
          }}
        />
      </Row>

      <Row justify="between" align="center" gap="md" wrap>
        <Text variant="muted" tone="muted">
          Time
        </Text>
        <SegmentedControl
          ariaLabel="Tonight's Sky time"
          items={[
            { id: "live", label: "Live" },
            { id: "tonight", label: "Tonight 10:30 PM" },
          ]}
          value={nightPreview ? "tonight" : "live"}
          onChange={(next) => {
            if (saving) return;
            const previewAt = next === "tonight" ? computeTonightTimestamp() : null;
            setNightPreview(next === "tonight");
            void updateSky({ previewAt });
          }}
        />
      </Row>
    </Stack>
  );
}

export function ThemeSettingsPanel() {
  const themeId = useStore(ui, (s) => s.theme);
  const rawAppearance = useStore(ui, (s) => s.appearance);
  const [creditsOpen, setCreditsOpen] = useState(false);

  const activeId = canonicalThemeId(themeId);
  const pkg = getThemePackage(activeId);
  const appearance = normalizeAppearance(activeId, rawAppearance);
  const isScene = pkg?.kind === "scene";
  const supportsBoth = pkg ? themeHasBothModes(pkg) : false;
  const currentMode: Mode =
    appearance.mode && pkg?.variants[appearance.mode]
      ? appearance.mode
      : pkg?.variants.dark
        ? "dark"
        : "light";

  const showWeather = activeId === "forest" || activeId === "kyoto-garden";
  const showSky = activeId === "tonights-sky";

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="md" wrap>
        <Stack gap="none">
          <Text variant="heading" tone="heading" as="h3" className="text-sm font-medium">
            Appearance &amp; Theme
          </Text>
          <Text variant="micro" tone="subtle">
            Live WebGL scenes with frosted glass cards or crisp solid themes.
          </Text>
        </Stack>
        {supportsBoth && (
          <SegmentedControl
            ariaLabel="Theme color mode"
            items={MODE_OPTIONS}
            value={currentMode}
            onChange={(next) => setThemeAppearance({ mode: next })}
          />
        )}
      </Row>

      <ThemeGrid
        registry={THEME_REGISTRY}
        mode={currentMode}
        selectedId={activeId}
        onPick={(choice) => {
          const targetPkg = choice.theme;
          const keepMode =
            appearance.mode && targetPkg.variants[appearance.mode] ? appearance.mode : undefined;
          setTheme(choice.id as ThemeId, keepMode);
        }}
      />

      <div className="grid grid-cols-1 gap-x-8 gap-y-4 border-t border-border-seam pt-4 md:grid-cols-2">
        <Stack gap="md">
          {SLIDERS.map((slider) => {
            const value = appearance[slider.key];
            return (
              <label key={slider.key} className="grid grid-cols-[96px_1fr_40px] items-center gap-3">
                <Text variant="muted" tone={isScene ? "default" : "subtle"}>
                  {slider.label}
                </Text>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  disabled={!isScene}
                  aria-label={slider.label}
                  value={isScene ? value : 0}
                  onChange={(e) =>
                    setThemeAppearance({
                      [slider.key]: Math.round(Number(e.target.value) * 100) / 100,
                    })
                  }
                  className="h-1.5 w-full cursor-pointer accent-foreground disabled:cursor-default disabled:opacity-40"
                />
                <output className="text-right text-xs text-subtle-foreground tabular-nums">
                  {isScene ? `${Math.round(value * 100)}%` : "–"}
                </output>
              </label>
            );
          })}
        </Stack>

        <Stack gap="sm">
          {SWITCHES.map((item) => {
            const disabled = !isScene;
            const checked = Boolean(appearance.effects[item.key]) && isScene;
            return (
              <div key={item.key} className="flex items-center justify-between gap-3">
                <Text variant="muted" tone={disabled ? "subtle" : "default"}>
                  {item.label}
                </Text>
                <button
                  type="button"
                  role="switch"
                  aria-checked={checked}
                  aria-label={item.label}
                  disabled={disabled}
                  onClick={() =>
                    setThemeAppearance({
                      effects: {
                        ...appearance.effects,
                        [item.key]: !appearance.effects[item.key],
                      },
                    })
                  }
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-default disabled:opacity-45",
                    checked
                      ? "border-foreground/30 bg-foreground"
                      : "border-border bg-surface-recessed",
                  )}
                >
                  <span
                    className={cn(
                      "inline-block size-3.5 rounded-full transition-transform",
                      checked
                        ? "translate-x-4 bg-background"
                        : "translate-x-0.5 bg-muted-foreground",
                    )}
                  />
                </button>
              </div>
            );
          })}
        </Stack>
      </div>

      {showWeather && <LocationWeatherControls themeName={pkg?.name ?? "Scene"} />}
      {showSky && <TonightSkyControls />}
      {showSky && <LocationWeatherControls themeName="Tonight's Sky" />}

      <Row justify="between" align="center" gap="sm" className="border-t border-border-seam pt-3">
        <button
          type="button"
          onClick={() => setCreditsOpen((v) => !v)}
          className="inline-flex cursor-pointer items-center gap-1 text-[11.5px] text-subtle-foreground transition-colors hover:text-foreground"
        >
          {creditsOpen ? (
            <ChevronDown className="size-3 shrink-0" />
          ) : (
            <ChevronRight className="size-3 shrink-0" />
          )}
          <span>Scene &amp; font credits</span>
        </button>

        <ActionButton variant="secondary" size="xs" onClick={() => resetThemeAppearance()}>
          <RotateCcw className="size-3" />
          <span>Reset defaults</span>
        </ActionButton>
      </Row>

      {creditsOpen && (
        <Surface level="recessed" bordered="all" radius="md" padding="sm">
          <Stack gap="xs">
            <Text variant="micro" tone="muted">
              Live WebGL scenes, glass tokens, and Jost variable font (OFL-1.1) ported from BB
              Studio (MIT).
            </Text>
            <Text variant="micro" tone="subtle">
              Weather data by Open-Meteo.com (CC BY 4.0). Ephemeris by Astronomy Engine (MIT). Stars
              from Yale Bright Star Catalogue (public domain). Constellations from d3-celestial
              (BSD-3-Clause).
            </Text>
          </Stack>
        </Surface>
      )}
    </Stack>
  );
}
