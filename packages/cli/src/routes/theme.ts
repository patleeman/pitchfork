import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { BodyTooLargeError, readJsonBody, sendJson } from "./context.js";

const FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const GEOCODING_URL = "https://geocoding-api.open-meteo.com/v1/search";
const WEATHER_TTL_MS = 20 * 60_000;
const RETRY_MS = 5 * 60_000;
const STALE_MS = 3 * 60 * 60_000;
const FETCH_TIMEOUT_MS = 8000;
const MAX_BODY_BYTES = 8 * 1024;
const MIN_PREVIEW_MS = Date.UTC(1900, 0, 1);
const MAX_PREVIEW_MS = Date.UTC(2200, 0, 1);
const ZONE_FILES = ["/usr/share/zoneinfo/zone1970.tab", "/usr/share/zoneinfo/zone.tab"];

export type WeatherKind = "clear" | "cloud" | "fog" | "rain" | "snow";

export interface ThemePlace {
  name: string;
  latitude: number;
  longitude: number;
  source: "city" | "time zone";
}

export interface ThemeWeather {
  kind: WeatherKind;
  code: number;
  cloud: number;
  rain: number;
  snow: number;
  fog: number;
  temperature: number | null;
  observedAt: number;
}

export interface ThemeSkyPayload {
  place: ThemePlace | null;
  weather: ThemeWeather | null;
}

export type SkyView = "follow" | "south" | "east" | "west";

export interface ThemeTonightPayload {
  place: ThemePlace | null;
  view: SkyView;
  previewAt: number | null;
}

export interface PlaceSuggestion {
  name: string;
  admin1?: string;
  country?: string;
  latitude: number;
  longitude: number;
  label: string;
}

interface StoredThemePrefs {
  city: ThemePlace | null;
  view: SkyView;
  previewAt: number | null;
}

const DEFAULT_STORED: StoredThemePrefs = {
  city: null,
  view: "follow",
  previewAt: null,
};

const SKY_VIEWS = new Set<string>(["follow", "south", "east", "west"]);

export interface ThemeRouteHandler {
  handle(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean>;
}

const coarse = (value: number) => Math.round(value * 10) / 10;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function validLatLon(lat: number | null, lon: number | null): lat is number {
  return lat !== null && lon !== null && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

function isValidPreviewTimestamp(value: number): boolean {
  return Number.isFinite(value) && value >= MIN_PREVIEW_MS && value <= MAX_PREVIEW_MS;
}

const RAIN_CODE: Record<number, number> = {
  51: 0.3,
  53: 0.4,
  55: 0.5,
  56: 0.35,
  57: 0.5,
  61: 0.5,
  63: 0.75,
  65: 1,
  66: 0.55,
  67: 0.85,
  80: 0.5,
  81: 0.75,
  82: 1,
  95: 0.9,
  96: 1,
  99: 1,
};
const SNOW_CODE: Record<number, number> = { 71: 0.4, 73: 0.7, 75: 1, 77: 0.3, 85: 0.6, 86: 1 };
const FOG_CODE: Record<number, number> = { 45: 0.75, 48: 0.9 };
const CLOUD_CODE: Record<number, number> = { 0: 0, 1: 0.2, 2: 0.5, 3: 0.95 };

function weatherFromCode(
  code: number,
  cloudCover: number | null,
  temperature: number | null,
  observedAt: number,
): ThemeWeather {
  const rain = RAIN_CODE[code] ?? 0;
  const snow = SNOW_CODE[code] ?? 0;
  const fog = FOG_CODE[code] ?? 0;
  const byCode = CLOUD_CODE[code] ?? (rain || snow ? 0.85 : fog ? 0.7 : 0.5);
  const cloud = cloudCover === null ? byCode : Math.min(1, Math.max(0, cloudCover / 100));
  const kind: WeatherKind = snow
    ? "snow"
    : rain
      ? "rain"
      : fog
        ? "fog"
        : cloud >= 0.6
          ? "cloud"
          : "clear";
  return {
    kind,
    code,
    cloud: Math.round(cloud * 100) / 100,
    rain,
    snow,
    fog,
    temperature,
    observedAt,
  };
}

function parseForecast(body: unknown, observedAt: number): ThemeWeather | null {
  const current = record(record(body)?.current);
  const code = finite(current?.weather_code);
  if (current === null || code === null) return null;
  return weatherFromCode(
    Math.round(code),
    finite(current.cloud_cover),
    finite(current.temperature_2m),
    observedAt,
  );
}

function parseGeocodeFirst(body: unknown): ThemePlace | null {
  const results = record(body)?.results;
  const first = Array.isArray(results) ? record(results[0]) : null;
  const latitude = finite(first?.latitude);
  const longitude = finite(first?.longitude);
  if (
    !first ||
    !validLatLon(latitude, longitude) ||
    longitude === null ||
    typeof first.name !== "string"
  ) {
    return null;
  }
  const country = typeof first.country === "string" ? `, ${first.country}` : "";
  return {
    name: `${first.name}${country}`,
    latitude: coarse(latitude),
    longitude: coarse(longitude),
    source: "city",
  };
}

function parseGeocodeList(body: unknown): PlaceSuggestion[] {
  const results = record(body)?.results;
  if (!Array.isArray(results)) return [];
  const out: PlaceSuggestion[] = [];
  for (const item of results) {
    const r = record(item);
    const latitude = finite(r?.latitude);
    const longitude = finite(r?.longitude);
    if (
      !r ||
      !validLatLon(latitude, longitude) ||
      longitude === null ||
      typeof r.name !== "string"
    ) {
      continue;
    }
    const admin1 = typeof r.admin1 === "string" ? r.admin1 : undefined;
    const country = typeof r.country === "string" ? r.country : undefined;
    const label = [r.name, admin1, country].filter(Boolean).join(", ");
    out.push({
      name: r.name,
      ...(admin1 ? { admin1 } : {}),
      ...(country ? { country } : {}),
      latitude: coarse(latitude),
      longitude: coarse(longitude),
      label,
    });
  }
  return out;
}

function coordinate(text: string, degreeDigits: number): number {
  const sign = text.startsWith("-") ? -1 : 1;
  const digits = text.slice(1);
  const degrees = Number(digits.slice(0, degreeDigits));
  const minutes = Number(digits.slice(degreeDigits, degreeDigits + 2));
  const seconds =
    digits.length > degreeDigits + 2 ? Number(digits.slice(degreeDigits + 2, degreeDigits + 4)) : 0;
  return sign * (degrees + minutes / 60 + seconds / 3600);
}

export function zonePlaceFromTable(table: string, timeZone: string): ThemePlace | null {
  for (const line of table.split("\n")) {
    if (line.startsWith("#")) continue;
    const [, coordinates, zone] = line.split("\t");
    if (zone !== timeZone || !coordinates) continue;
    const match = /^([+-]\d{4,6})([+-]\d{5,7})$/.exec(coordinates);
    if (!match) return null;
    const lat = coordinate(match[1] ?? "+0000", 2);
    const lon = coordinate(match[2] ?? "+00000", 3);
    if (!validLatLon(lat, lon)) return null;
    const name = (timeZone.split("/").pop() ?? timeZone).replace(/_/g, " ");
    return {
      name,
      latitude: coarse(lat),
      longitude: coarse(lon),
      source: "time zone",
    };
  }
  return null;
}

async function readZoneTable(): Promise<string | null> {
  for (const file of ZONE_FILES) {
    const content = await readFile(file, "utf8").catch(() => null);
    if (content !== null) return content;
  }
  return null;
}

export async function fetchOpenMeteoJson(
  url: URL,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  if (url.protocol !== "https:") throw new Error("Only HTTPS theme lookups are allowed");
  const allowedHost =
    url.host === "api.open-meteo.com" || url.host === "geocoding-api.open-meteo.com";
  if (!allowedHost) throw new Error(`Disallowed theme lookup host: ${url.host}`);
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "manual",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`Rejected redirect from ${url.host} (${response.status})`);
  }
  if (!response.ok) throw new Error(`${url.host} answered ${response.status}`);
  return response.json();
}

export interface ThemeRouteDeps {
  dataDir: string;
  fetchJson?: (url: URL) => Promise<unknown>;
  now?: () => number;
  zoneTable?: () => Promise<string | null>;
}

interface WeatherCacheEntry {
  key: string;
  weather: ThemeWeather | null;
  fetchedAt: number;
  failedAt: number | null;
}

export function createThemeHandler(deps: ThemeRouteDeps): ThemeRouteHandler {
  const prefsFile = path.join(deps.dataDir, "theme-prefs.json");
  const fetchJson = deps.fetchJson ?? ((url) => fetchOpenMeteoJson(url));
  const now = deps.now ?? Date.now;
  let storedCache: StoredThemePrefs | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  let writeSeq = 0;
  let weatherCache: WeatherCacheEntry | null = null;
  let weatherPending: { key: string; promise: Promise<ThemeWeather | null> } | null = null;
  let zonesPromise: Promise<string | null> | null = null;

  async function readPrefs(): Promise<StoredThemePrefs> {
    if (storedCache) return storedCache;
    try {
      const raw = await readFile(prefsFile, "utf8");
      const parsed = record(JSON.parse(raw));
      const cityObj = record(parsed?.city);
      const lat = finite(cityObj?.latitude);
      const lon = finite(cityObj?.longitude);
      const city: ThemePlace | null =
        cityObj && typeof cityObj.name === "string" && validLatLon(lat, lon) && lon !== null
          ? {
              name: cityObj.name,
              latitude: coarse(lat),
              longitude: coarse(lon),
              source: "city",
            }
          : null;
      const view: SkyView =
        typeof parsed?.view === "string" && SKY_VIEWS.has(parsed.view)
          ? (parsed.view as SkyView)
          : "follow";
      const previewCandidate = finite(parsed?.previewAt);
      const previewAt =
        previewCandidate !== null && isValidPreviewTimestamp(previewCandidate)
          ? previewCandidate
          : null;
      storedCache = { city, view, previewAt };
      return storedCache;
    } catch {
      storedCache = { ...DEFAULT_STORED };
      return storedCache;
    }
  }

  function updatePrefs(
    mutate: (current: StoredThemePrefs) => StoredThemePrefs,
  ): Promise<StoredThemePrefs> {
    let result: StoredThemePrefs = DEFAULT_STORED;
    const job = writeChain.then(async () => {
      const current = await readPrefs();
      const next = mutate(current);
      await mkdir(deps.dataDir, { recursive: true });
      writeSeq += 1;
      const tmpFile = path.join(deps.dataDir, `.theme-prefs.${process.pid}.${writeSeq}.tmp`);
      try {
        await writeFile(tmpFile, `${JSON.stringify(next, null, 2)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        await rename(tmpFile, prefsFile);
      } catch (err) {
        await unlink(tmpFile).catch(() => undefined);
        throw err;
      }
      // Update in-memory cache ONLY after atomic disk write succeeds.
      storedCache = next;
      result = next;
    });
    writeChain = job.catch(() => undefined);
    return job.then(() => result);
  }

  async function resolvePlace(timeZone: string | null): Promise<ThemePlace | null> {
    const prefs = await readPrefs();
    if (prefs.city) return prefs.city;
    if (!timeZone || timeZone.length > 80) return null;
    zonesPromise ??= (deps.zoneTable ?? readZoneTable)().catch(() => null);
    const table = await zonesPromise;
    return table ? zonePlaceFromTable(table, timeZone) : null;
  }

  function usableStale(entry: WeatherCacheEntry | null, ts: number): ThemeWeather | null {
    return entry?.weather && ts - entry.fetchedAt < STALE_MS ? entry.weather : null;
  }

  async function fetchWeather(
    key: string,
    place: ThemePlace,
    previous: WeatherCacheEntry | null,
  ): Promise<ThemeWeather | null> {
    try {
      const url = new URL(FORECAST_URL);
      url.searchParams.set("latitude", String(coarse(place.latitude)));
      url.searchParams.set("longitude", String(coarse(place.longitude)));
      url.searchParams.set("current", "weather_code,cloud_cover,temperature_2m");
      const body = await fetchJson(url);
      const ts = now();
      const parsed = parseForecast(body, ts);
      if (!parsed) throw new Error("Missing current weather");
      weatherCache = { key, weather: parsed, fetchedAt: ts, failedAt: null };
      return parsed;
    } catch {
      const ts = now();
      weatherCache = {
        key,
        weather: previous?.weather ?? null,
        fetchedAt: previous?.fetchedAt ?? 0,
        failedAt: ts,
      };
      return usableStale(weatherCache, ts);
    }
  }

  async function getWeather(place: ThemePlace): Promise<ThemeWeather | null> {
    const key = `${coarse(place.latitude)},${coarse(place.longitude)}`;
    const ts = now();
    const cached = weatherCache?.key === key ? weatherCache : null;
    if (cached?.weather && ts - cached.fetchedAt < WEATHER_TTL_MS) return cached.weather;
    if (
      cached?.failedAt !== null &&
      cached?.failedAt !== undefined &&
      ts - cached.failedAt < RETRY_MS
    ) {
      return usableStale(cached, ts);
    }
    if (weatherPending?.key === key) return weatherPending.promise;
    const promise = fetchWeather(key, place, cached).finally(() => {
      if (weatherPending?.key === key) weatherPending = null;
    });
    weatherPending = { key, promise };
    return promise;
  }

  return {
    async handle(method, pathname, url, req, res) {
      if (!pathname.startsWith("/api/v1/theme/")) return false;

      if (method === "GET" && pathname === "/api/v1/theme/weather") {
        const tz = url.searchParams.get("tz")?.trim() || null;
        const place = await resolvePlace(tz);
        const weather = place ? await getWeather(place) : null;
        sendJson(res, 200, { place, weather } satisfies ThemeSkyPayload);
        return true;
      }

      if (method === "GET" && pathname === "/api/v1/theme/weather/search") {
        const query = url.searchParams.get("q")?.trim() ?? "";
        if (query.length < 2 || query.length > 120) {
          sendJson(res, 200, { results: [] });
          return true;
        }
        try {
          const geoUrl = new URL(GEOCODING_URL);
          geoUrl.searchParams.set("name", query);
          geoUrl.searchParams.set("count", "6");
          geoUrl.searchParams.set("language", "en");
          geoUrl.searchParams.set("format", "json");
          const body = await fetchJson(geoUrl);
          sendJson(res, 200, { results: parseGeocodeList(body) });
        } catch {
          sendJson(res, 200, { results: [] });
        }
        return true;
      }

      if (method === "POST" && pathname === "/api/v1/theme/weather/city") {
        let body: Record<string, unknown>;
        try {
          body = (await readJsonBody(req, MAX_BODY_BYTES)) as Record<string, unknown>;
        } catch (err) {
          const status = err instanceof BodyTooLargeError ? 413 : 400;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
          return true;
        }
        if (body.city === null) {
          try {
            await updatePrefs((cur) => ({ ...cur, city: null }));
            weatherCache = null;
            sendJson(res, 200, { place: null, weather: null } satisfies ThemeSkyPayload);
          } catch (err) {
            sendJson(res, 500, {
              error: `Couldn't save theme preferences: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          return true;
        }

        const hasCoords = body.latitude !== undefined || body.longitude !== undefined;
        let place: ThemePlace | null = null;

        if (hasCoords) {
          const name = typeof body.name === "string" ? body.name.trim() : "";
          const lat = finite(body.latitude);
          const lon = finite(body.longitude);
          if (!name || name.length > 160) {
            sendJson(res, 400, { error: "Place name must be 1–160 characters." });
            return true;
          }
          if (!validLatLon(lat, lon) || lon === null) {
            sendJson(res, 400, {
              error:
                "Coordinates must be finite with latitude in [-90, 90] and longitude in [-180, 180].",
            });
            return true;
          }
          const country =
            typeof body.country === "string" && body.country.trim()
              ? `, ${body.country.trim()}`
              : "";
          const label = name.includes(",") ? name : `${name}${country}`;
          place = {
            name: label,
            latitude: coarse(lat),
            longitude: coarse(lon),
            source: "city",
          };
        } else {
          const city = typeof body.city === "string" ? body.city.trim() : "";
          if (!city || city.length > 120) {
            sendJson(res, 400, { error: "City name must be 1–120 characters." });
            return true;
          }
          try {
            const geoUrl = new URL(GEOCODING_URL);
            geoUrl.searchParams.set("name", city);
            geoUrl.searchParams.set("count", "1");
            geoUrl.searchParams.set("language", "en");
            geoUrl.searchParams.set("format", "json");
            const geoBody = await fetchJson(geoUrl);
            place = parseGeocodeFirst(geoBody);
            if (!place) {
              sendJson(res, 404, { error: `No place named ${city}.` });
              return true;
            }
          } catch {
            sendJson(res, 502, { error: `Couldn't look up ${city}: Open-Meteo didn't answer.` });
            return true;
          }
        }

        try {
          await updatePrefs((cur) => ({ ...cur, city: place }));
          weatherCache = null;
          const weather = await getWeather(place);
          sendJson(res, 200, { place, weather } satisfies ThemeSkyPayload);
        } catch (err) {
          sendJson(res, 500, {
            error: `Couldn't save theme preferences: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return true;
      }

      if (method === "GET" && pathname === "/api/v1/theme/sky") {
        const tz = url.searchParams.get("tz")?.trim() || null;
        const prefs = await readPrefs();
        const place = await resolvePlace(tz);
        sendJson(res, 200, {
          place,
          view: prefs.view,
          previewAt: prefs.previewAt,
        } satisfies ThemeTonightPayload);
        return true;
      }

      if (method === "POST" && pathname === "/api/v1/theme/sky") {
        let body: Record<string, unknown>;
        try {
          body = (await readJsonBody(req, MAX_BODY_BYTES)) as Record<string, unknown>;
        } catch (err) {
          const status = err instanceof BodyTooLargeError ? 413 : 400;
          sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
          return true;
        }
        if (body.view !== undefined) {
          if (typeof body.view !== "string" || !SKY_VIEWS.has(body.view)) {
            sendJson(res, 400, {
              error: "Invalid sky view. Expected one of: follow, south, east, west.",
            });
            return true;
          }
        }
        if (body.previewAt !== undefined && body.previewAt !== null) {
          const ts = finite(body.previewAt);
          if (ts === null || !isValidPreviewTimestamp(ts)) {
            sendJson(res, 400, {
              error:
                "Invalid previewAt timestamp. Expected a finite ms value between 1900 and 2200.",
            });
            return true;
          }
        }
        try {
          const next = await updatePrefs((cur) => ({
            ...cur,
            view: typeof body.view === "string" ? (body.view as SkyView) : cur.view,
            previewAt:
              body.previewAt === undefined
                ? cur.previewAt
                : body.previewAt === null
                  ? null
                  : (body.previewAt as number),
          }));
          const place = await resolvePlace(null);
          sendJson(res, 200, {
            place,
            view: next.view,
            previewAt: next.previewAt,
          } satisfies ThemeTonightPayload);
        } catch (err) {
          sendJson(res, 500, {
            error: `Couldn't save theme preferences: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return true;
      }

      return false;
    },
  };
}
