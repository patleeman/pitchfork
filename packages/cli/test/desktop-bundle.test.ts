import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadDaemonConfig, startPitchforkDaemon } from "../src/index.js";
import { HttpApiError, type RouteContext, sendJson } from "../src/routes/context.js";
import {
  createDesktopBundleService,
  handleDesktopBundleRoutes,
  parseSafeBundleRelativePath,
  scanDesktopBundleDir,
} from "../src/routes/desktop-bundle.js";
import { SettingsStore } from "../src/settings.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pitchfork-bundle-test-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeDistFile(distDir: string, relPath: string, content: string | Buffer): string {
  const full = path.join(distDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return crypto.createHash("sha256").update(content).digest("hex");
}

function makeFakeDist(): string {
  const dist = makeTempDir("pitchfork-dist-");
  writeDistFile(
    dist,
    "index.html",
    '<!doctype html><html><body><script src="./assets/app-123.js"></script></body></html>',
  );
  writeDistFile(dist, "assets/app-123.js", "console.log('v1');");
  writeDistFile(dist, "assets/style-456.css", "body{color:#fff;}");
  writeDistFile(dist, "theme-init.js", "// init");
  writeDistFile(
    dist,
    "assets/icon.png",
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );
  return dist;
}

async function withBundleServer(
  service: ReturnType<typeof createDesktopBundleService>,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const ctx = { desktopBundle: service } as unknown as RouteContext;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      const handled = await handleDesktopBundleRoutes(
        ctx,
        req.method ?? "GET",
        url.pathname,
        req,
        res,
      );
      if (!handled) {
        sendJson(res, 404, { error: "Not found" });
      }
    } catch (err) {
      if (err instanceof HttpApiError) {
        sendJson(res, err.status, {
          error: err.message,
          ...(err.code ? { code: err.code } : {}),
          ...(err.details ? err.details : {}),
        });
        return;
      }
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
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

afterEach(() => {
  delete process.env["PITCHFORK_DESKTOP_DIST_DIR"];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("desktop-bundle path validation", () => {
  it("accepts clean relative paths and rejects traversal/control/malformed tails", () => {
    expect(parseSafeBundleRelativePath("index.html")).toEqual({
      ok: true,
      relPosix: "index.html",
      segments: ["index.html"],
    });
    expect(parseSafeBundleRelativePath("assets/app-123.js")).toEqual({
      ok: true,
      relPosix: "assets/app-123.js",
      segments: ["assets", "app-123.js"],
    });
    expect(parseSafeBundleRelativePath("assets/font%20name.woff2")).toEqual({
      ok: true,
      relPosix: "assets/font name.woff2",
      segments: ["assets", "font name.woff2"],
    });

    const badCases = [
      "",
      "/index.html",
      "../secret.txt",
      "assets/../../secret.txt",
      "%2e%2e/secret.txt",
      "assets/%2E%2E/secret.txt",
      "assets/./app.js",
      "assets//app.js",
      "assets\\app.js",
      "assets/foo%5cbar.js",
      "assets/foo%2fbar.js",
      "assets/bad%00name.js",
      "assets/%E0%A4%A",
    ];
    for (const raw of badCases) {
      const res = parseSafeBundleRelativePath(raw);
      expect(res.ok, `expected rejection for ${JSON.stringify(raw)}`).toBe(false);
    }
  });
});

describe("desktop-bundle manifest scanning and serving", () => {
  it("returns unavailable when dist directory is missing or lacks index.html", () => {
    const missing = path.join(makeTempDir(), "does-not-exist");
    expect(scanDesktopBundleDir(missing).manifest).toEqual({
      available: false,
      hash: null,
      builtAt: null,
      files: [],
    });

    const empty = makeTempDir("pitchfork-empty-dist-");
    writeDistFile(empty, "assets/only.js", "export {};");
    expect(scanDesktopBundleDir(empty).manifest).toEqual({
      available: false,
      hash: null,
      builtAt: null,
      files: [],
    });

    const events: unknown[] = [];
    const svc = createDesktopBundleService({ distDir: empty, broadcast: (e) => events.push(e) });
    expect(svc.publish()).toBeNull();
    expect(events).toEqual([]);
  });

  it("computes deterministic sorted SHA-256 hashes and skips symlinks", () => {
    const distA = makeFakeDist();
    const distB = makeFakeDist();
    const outside = makeTempDir("pitchfork-outside-");
    const secretFile = path.join(outside, "secret.txt");
    fs.writeFileSync(secretFile, "top-secret");

    fs.symlinkSync(secretFile, path.join(distA, "leak.txt"));
    fs.symlinkSync(outside, path.join(distA, "linked-dir"));
    fs.writeFileSync(path.join(distA, ".DS_Store"), "junk");

    const scanA = scanDesktopBundleDir(distA);
    const scanB = scanDesktopBundleDir(distB);

    expect(scanA.manifest.available).toBe(true);
    expect(scanA.manifest.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(scanA.manifest.hash).toBe(scanB.manifest.hash);
    expect(scanA.manifest.files.map((f) => f.path)).toEqual([
      "assets/app-123.js",
      "assets/icon.png",
      "assets/style-456.css",
      "index.html",
      "theme-init.js",
    ]);

    // Symlinked dist root itself is rejected cleanly.
    const rootLink = path.join(makeTempDir("pitchfork-rootlink-"), "dist-link");
    fs.symlinkSync(distB, rootLink);
    expect(scanDesktopBundleDir(rootLink).manifest.available).toBe(false);

    // Changing a single file changes the manifest hash.
    writeDistFile(distB, "assets/app-123.js", "console.log('v2');");
    const scanB2 = scanDesktopBundleDir(distB);
    expect(scanB2.manifest.hash).not.toBe(scanA.manifest.hash);
  });

  it("serves files with accurate headers, rejects symlinks/traversal, and detects torn files", async () => {
    const dist = makeFakeDist();
    const outside = makeTempDir("pitchfork-outside-");
    const secretFile = path.join(outside, "secret.txt");
    fs.writeFileSync(secretFile, "do-not-leak");
    fs.symlinkSync(secretFile, path.join(dist, "leak.txt"));

    const events: unknown[] = [];
    const svc = createDesktopBundleService({ distDir: dist, broadcast: (e) => events.push(e) });

    await withBundleServer(svc, async (baseUrl) => {
      const manifestRes = await fetch(`${baseUrl}/api/v1/desktop-bundle/manifest`);
      expect(manifestRes.status).toBe(200);
      expect(manifestRes.headers.get("cache-control")).toBe("no-store");
      const manifest = (await manifestRes.json()) as {
        available: boolean;
        hash: string;
        builtAt: string;
        files: { path: string; sha256: string; size: number }[];
      };
      expect(manifest.available).toBe(true);
      expect(manifest.files.length).toBe(5);

      const indexRes = await fetch(`${baseUrl}/api/v1/desktop-bundle/files/index.html`);
      expect(indexRes.status).toBe(200);
      expect(indexRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(indexRes.headers.get("cache-control")).toBe("no-store");
      expect(indexRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(indexRes.headers.get("etag")).toMatch(/^"[0-9a-f]{64}"$/);

      const assetRes = await fetch(`${baseUrl}/api/v1/desktop-bundle/files/assets/app-123.js`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(assetRes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(await assetRes.text()).toBe("console.log('v1');");

      const pngRes = await fetch(`${baseUrl}/api/v1/desktop-bundle/files/assets/icon.png`);
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await pngRes.arrayBuffer()).byteLength).toBe(8);

      const headRes = await fetch(`${baseUrl}/api/v1/desktop-bundle/files/assets/style-456.css`, {
        method: "HEAD",
      });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("content-type")).toBe("text/css; charset=utf-8");
      expect(await headRes.text()).toBe("");

      // Reject symlink and traversal attempts (raw HTTP path so client fetch won't normalize %2e%2e).
      expect((await fetch(`${baseUrl}/api/v1/desktop-bundle/files/leak.txt`)).status).toBe(403);
      const parsedBase = new URL(baseUrl);
      const traversalStatus = await new Promise<number>((resolve, reject) => {
        const req = http.get(
          {
            hostname: parsedBase.hostname,
            port: Number(parsedBase.port),
            path: "/api/v1/desktop-bundle/files/%2e%2e/secret.txt",
          },
          (r) => {
            r.resume();
            resolve(r.statusCode ?? 0);
          },
        );
        req.on("error", reject);
      });
      expect(traversalStatus).toBe(400);
      expect((await fetch(`${baseUrl}/api/v1/desktop-bundle/files/missing.js`)).status).toBe(404);

      // Simulate a torn rebuild on disk without calling publish yet.
      writeDistFile(dist, "assets/app-123.js", "console.log('v2-unpub');");
      const tornRes = await fetch(`${baseUrl}/api/v1/desktop-bundle/files/assets/app-123.js`);
      expect(tornRes.status).toBe(409);

      // Publishing rescans and broadcasts the updated hash.
      const pubRes = await fetch(`${baseUrl}/api/v1/desktop-bundle/publish`, { method: "POST" });
      expect(pubRes.status).toBe(200);
      const pub = (await pubRes.json()) as {
        ok: boolean;
        hash: string;
        changed: boolean;
        builtAt: string;
        fileCount: number;
      };
      expect(pub.ok).toBe(true);
      expect(pub.changed).toBe(true);
      expect(pub.hash).not.toBe(manifest.hash);
      expect(pub.fileCount).toBe(5);
      expect(events).toEqual([
        {
          type: "desktop_bundle_updated",
          hash: pub.hash,
          builtAt: pub.builtAt,
        },
      ]);

      // After publish, the new bytes serve cleanly with 200.
      const v2Res = await fetch(`${baseUrl}/api/v1/desktop-bundle/files/assets/app-123.js`);
      expect(v2Res.status).toBe(200);
      expect(await v2Res.text()).toBe("console.log('v2-unpub');");
    });
  });

  it("loads desktopDistDir with env > settings.json precedence", () => {
    const dataDir = makeTempDir("pitchfork-cfg-");
    const store = new SettingsStore(dataDir);
    store.update({ daemon: { desktopDistDir: "/custom/from-settings" } });

    const fromSettings = loadDaemonConfig({ dataDir });
    expect(fromSettings.desktopDistDir).toBe("/custom/from-settings");

    process.env["PITCHFORK_DESKTOP_DIST_DIR"] = "/custom/from-env";
    const fromEnv = loadDaemonConfig({ dataDir });
    expect(fromEnv.desktopDistDir).toBe("/custom/from-env");
  });

  it("enforces bearer auth on publish and broadcasts desktop_bundle_updated over WS", async () => {
    const dataDir = makeTempDir("pitchfork-daemon-bundle-");
    const dist = makeFakeDist();
    const apiToken = "test-bundle-token-123";
    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken,
        desktopDistDir: dist,
      }),
    });

    let ws: WebSocket | null = null;
    try {
      const baseUrl = daemon.baseUrl;
      const wsUrl = `${baseUrl.replace(/^http/, "ws")}/api/ws?token=${encodeURIComponent(apiToken)}`;

      // Unauthenticated request is rejected.
      const unauthRes = await fetch(`${baseUrl}/api/v1/desktop-bundle/publish`, {
        method: "POST",
      });
      expect(unauthRes.status).toBe(401);

      const socket = new WebSocket(wsUrl);
      ws = socket;
      await new Promise<void>((resolve, reject) => {
        socket.once("open", () => resolve());
        socket.once("error", reject);
      });

      const received = new Promise<{ type: string; hash: string; builtAt: string }>((resolve) => {
        socket.on("message", (raw) => {
          const parsed = JSON.parse(String(raw)) as {
            type: string;
            hash?: string;
            builtAt?: string;
          };
          if (parsed.type === "desktop_bundle_updated" && parsed.hash && parsed.builtAt) {
            resolve({ type: parsed.type, hash: parsed.hash, builtAt: parsed.builtAt });
          }
        });
      });

      writeDistFile(dist, "assets/app-123.js", "console.log('ws-broadcast');");
      const pubRes = await fetch(`${baseUrl}/api/v1/desktop-bundle/publish`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiToken}` },
      });
      expect(pubRes.status).toBe(200);
      const pubBody = (await pubRes.json()) as { hash: string; builtAt: string };

      const wsEvent = await received;
      expect(wsEvent).toEqual({
        type: "desktop_bundle_updated",
        hash: pubBody.hash,
        builtAt: pubBody.builtAt,
      });
    } finally {
      ws?.close();
      await daemon.close();
    }
  });
});
