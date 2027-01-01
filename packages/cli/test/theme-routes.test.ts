import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createThemeHandler, fetchOpenMeteoJson, zonePlaceFromTable } from "../src/routes/theme.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function withServer(
  handler: ReturnType<typeof createThemeHandler>,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handled = await handler.handle(req.method ?? "GET", url.pathname, url, req, res);
    if (!handled) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "Not found" }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("theme daemon routes", () => {
  it("parses tz zone tables into coarse coordinates", () => {
    const table = "# comment\nJP\t+353916+1394441\tAsia/Tokyo\n";
    const place = zonePlaceFromTable(table, "Asia/Tokyo");
    expect(place).toEqual({
      name: "Tokyo",
      latitude: 35.7,
      longitude: 139.7,
      source: "time zone",
    });
  });

  it("rejects redirects and disallowed hosts on Open-Meteo fetch", async () => {
    await expect(
      fetchOpenMeteoJson(
        new URL("https://evil.example/v1/forecast"),
        async () => new Response("{}", { status: 200 }),
      ),
    ).rejects.toThrow("Disallowed theme lookup host");

    await expect(
      fetchOpenMeteoJson(
        new URL("https://api.open-meteo.com/v1/forecast"),
        async () =>
          new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/steal" },
          }),
      ),
    ).rejects.toThrow("Rejected redirect");
  });

  it("caches weather, preserves direct city coordinates, validates bounds, and persists atomically", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pf-theme-route-"));
    tempDirs.push(dir);
    let forecastCalls = 0;
    let geocodeCalls = 0;
    const handler = createThemeHandler({
      dataDir: dir,
      zoneTable: async () => "JP\t+353916+1394441\tAsia/Tokyo\n",
      fetchJson: async (url) => {
        if (url.host === "geocoding-api.open-meteo.com") {
          geocodeCalls += 1;
          return {
            results: [{ name: "Kyoto", country: "Japan", latitude: 35.01, longitude: 135.77 }],
          };
        }
        forecastCalls += 1;
        return {
          current: { weather_code: 2, cloud_cover: 40, temperature_2m: 14.2 },
        };
      },
    });

    await withServer(handler, async (base) => {
      const w1 = await (await fetch(`${base}/api/v1/theme/weather?tz=Asia/Tokyo`)).json();
      expect(w1.place.name).toBe("Tokyo");
      expect(w1.weather.kind).toBe("clear");
      expect(w1.weather.cloud).toBe(0.4);
      expect(forecastCalls).toBe(1);

      // Cached hit within TTL.
      const w2 = await (await fetch(`${base}/api/v1/theme/weather?tz=Asia/Tokyo`)).json();
      expect(w2.weather.code).toBe(2);
      expect(forecastCalls).toBe(1);

      // Direct coordinates skip re-geocoding.
      const directRes = await fetch(`${base}/api/v1/theme/weather/city`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "Springfield",
          country: "United States",
          latitude: 44.05,
          longitude: -123.02,
        }),
      });
      expect(directRes.status).toBe(200);
      const directBody = await directRes.json();
      expect(directBody.place).toEqual({
        name: "Springfield, United States",
        latitude: 44.1,
        longitude: -123,
        source: "city",
      });
      expect(geocodeCalls).toBe(0);

      // Out-of-bounds coordinates rejected with 400.
      const badCoords = await fetch(`${base}/api/v1/theme/weather/city`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Bad", latitude: 95, longitude: 10 }),
      });
      expect(badCoords.status).toBe(400);

      // Search endpoint.
      const searchRes = await (await fetch(`${base}/api/v1/theme/weather/search?q=Kyoto`)).json();
      expect(searchRes.results[0].label).toContain("Kyoto");
      expect(geocodeCalls).toBe(1);

      // Sky validation rejects invalid view & out-of-range timestamps.
      const badView = await fetch(`${base}/api/v1/theme/sky`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ view: "north" }),
      });
      expect(badView.status).toBe(400);

      const badTs = await fetch(`${base}/api/v1/theme/sky`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ previewAt: Date.UTC(1800, 0, 1) }),
      });
      expect(badTs.status).toBe(400);

      // Concurrent serialized writes persist cleanly with 0600 permissions.
      const [r1, r2] = await Promise.all([
        fetch(`${base}/api/v1/theme/sky`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ view: "east" }),
        }),
        fetch(`${base}/api/v1/theme/sky`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ previewAt: 1735689600000 }),
        }),
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);

      const skyGet = await (await fetch(`${base}/api/v1/theme/sky`)).json();
      expect(skyGet.view).toBe("east");
      expect(skyGet.previewAt).toBe(1735689600000);

      const prefsPath = path.join(dir, "theme-prefs.json");
      const raw = JSON.parse(readFileSync(prefsPath, "utf8"));
      expect(raw.view).toBe("east");
      expect(raw.previewAt).toBe(1735689600000);
      expect(statSync(prefsPath).mode & 0o777).toBe(0o600);
    });
  });

  it("leaves in-memory cache unchanged when disk write fails", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pf-theme-writefail-"));
    tempDirs.push(dir);
    // Replace theme-prefs.json path with a directory so atomic rename fails deterministically.
    const blocker = path.join(dir, "theme-prefs.json");
    writeFileSync(path.join(dir, "keep"), "ok", "utf8");
    const fs = await import("node:fs");
    fs.mkdirSync(blocker);

    const handler = createThemeHandler({
      dataDir: dir,
      zoneTable: async () => "JP\t+353916+1394441\tAsia/Tokyo\n",
      fetchJson: async () => ({ current: { weather_code: 0, cloud_cover: 0, temperature_2m: 20 } }),
    });

    await withServer(handler, async (base) => {
      const failRes = await fetch(`${base}/api/v1/theme/sky`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ view: "west" }),
      });
      expect(failRes.status).toBe(500);

      const afterRes = await (await fetch(`${base}/api/v1/theme/sky`)).json();
      expect(afterRes.view).toBe("follow");
    });
  });

  it("falls back cleanly when upstream weather fails", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pf-theme-fail-"));
    tempDirs.push(dir);
    const handler = createThemeHandler({
      dataDir: dir,
      zoneTable: async () => "JP\t+353916+1394441\tAsia/Tokyo\n",
      fetchJson: async () => {
        throw new Error("offline");
      },
    });
    await withServer(handler, async (base) => {
      const res = await fetch(`${base}/api/v1/theme/weather?tz=Asia/Tokyo`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.place.name).toBe("Tokyo");
      expect(body.weather).toBeNull();
    });
  });
});
