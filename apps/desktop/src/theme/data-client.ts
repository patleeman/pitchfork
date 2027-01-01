// Client bridge for live theme data (weather, city geocoding, Tonight's Sky view/place).
// Routes requests through the active Pitchfork fkd client transport so Tauri's strict CSP,
// bearer token auth, remote tailnet daemons, and demo mode all work identically.

import type { Sky } from "./forest/sky";
import type { SkyView } from "./tonight/projection";
import type { TonightSettings } from "./tonight/settings";

export interface PlaceSuggestion {
  name: string;
  admin1?: string;
  country?: string;
  latitude: number;
  longitude: number;
  label: string;
}

export type CitySelection =
  | string
  | {
      name: string;
      latitude: number;
      longitude: number;
      admin1?: string;
      country?: string;
    }
  | null;

export interface ThemeDataBridge {
  loadWeather(timeZone: string | null): Promise<Sky>;
  searchCities(query: string): Promise<PlaceSuggestion[]>;
  setWeatherCity(city: CitySelection): Promise<Sky>;
  loadSky(timeZone: string | null): Promise<TonightSettings>;
  setSkyOptions(patch: { view?: SkyView; previewAt?: number | null }): Promise<TonightSettings>;
}

const offlineBridge: ThemeDataBridge = {
  loadWeather: async () => ({ place: null, weather: null }),
  searchCities: async () => [],
  setWeatherCity: async () => ({ place: null, weather: null }),
  loadSky: async () => ({ place: null, view: "follow", previewAt: null }),
  setSkyOptions: async (patch) => ({
    place: null,
    view: patch.view ?? "follow",
    previewAt: patch.previewAt ?? null,
  }),
};

let activeBridge: ThemeDataBridge = offlineBridge;

export function setThemeDataBridge(bridge: ThemeDataBridge | null): void {
  activeBridge = bridge ?? offlineBridge;
}

export function themeDataBridge(): ThemeDataBridge {
  return activeBridge;
}
