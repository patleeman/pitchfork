import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import path from "node:path";
import type { DesignScreen } from "@pitchfork/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadDaemonConfig } from "../src/config.js";
import {
  buildThumbnailUrl,
  captureHtmlToPng,
  computeThumbnailRev,
  DesignThumbnailService,
  findChromiumBinary,
  isPngBuffer,
  pickCoverScreen,
  sanitizeHtmlForThumbnail,
} from "../src/design-thumbnails.js";
import { DesignsStore } from "../src/designs-store.js";
import { designsStoreFor } from "../src/extensions/designs.js";
import { startPitchforkDaemon } from "../src/server.js";

// Valid 1x1 PNG buffers with distinct pixel bytes so tests can assert updates.
const PNG_A = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const PNG_B = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("design-thumbnails helpers", () => {
  it("picks the most recently updated screen deterministically", () => {
    expect(pickCoverScreen([])).toBeUndefined();
    const screens: DesignScreen[] = [
      {
        id: "scr-1",
        round: 1,
        title: "First",
        viewport: { width: 1280, height: 800 },
        htmlRev: "aaa",
        version: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "scr-2",
        round: 1,
        title: "Second",
        viewport: { width: 390, height: 844 },
        htmlRev: "bbb",
        version: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
    ];
    expect(pickCoverScreen(screens)?.id).toBe("scr-2");
    expect(computeThumbnailRev(screens[0]!)).not.toBe(computeThumbnailRev(screens[1]!));
    expect(buildThumbnailUrl("dsn_TEST123", "abcdef0123456789")).toBe(
      "/api/v1/designs/dsn_TEST123/thumbnail?v=abcdef0123456789",
    );
  });

  it("strips refresh/base/competing CSP tags and prepends strict CSP", () => {
    const raw = `<!doctype html><html><head><base href="file:///etc/"><meta http-equiv="refresh" content="0;url=file:///etc/passwd"><meta http-equiv="Content-Security-Policy" content="default-src *"><title>T</title></head><body>Hi</body></html>`;
    const sanitized = sanitizeHtmlForThumbnail(raw);
    expect(sanitized.toLowerCase()).not.toContain('http-equiv="refresh"');
    expect(sanitized.toLowerCase()).not.toContain("<base ");
    expect(sanitized.toLowerCase()).not.toContain("default-src *");
    expect(sanitized).toContain("script-src 'none'");
    expect(sanitized.indexOf("Content-Security-Policy")).toBeLessThan(sanitized.indexOf("<title>"));
  });

  it("respects env disables and custom binary overrides", () => {
    expect(findChromiumBinary({ PITCHFORK_DESIGN_THUMBNAILS: "0" })).toBeNull();
    expect(findChromiumBinary({ PITCHFORK_CHROMIUM_PATH: "none" })).toBeNull();
    expect(findChromiumBinary({ PITCHFORK_CHROMIUM_PATH: "/does/not/exist/chrome" })).toBeNull();
  });
});

describe("DesignThumbnailService", () => {
  it("stores PNGs outside the Git repo, enforces bounded concurrency, and discards stale captures", async () => {
    const dataDir = makeTempDir("pf-thumb-svc-");
    const htmlByKey = new Map<string, string>();
    const updated: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let callNum = 0;

    const svc = new DesignThumbnailService({
      dataDir,
      concurrency: 2,
      readScreenHtml: async (designId, screenId) =>
        htmlByKey.get(`${designId}:${screenId}`) ?? "<html><body>empty</body></html>",
      onUpdated: (designId) => updated.push(designId),
      renderer: async ({ html }) => {
        callNum += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          if (html.includes("v1")) {
            firstStarted();
            await firstGate;
            return PNG_A;
          }
          return PNG_B;
        } finally {
          inFlight -= 1;
        }
      },
    });

    const d1 = "dsn_01TESTDESIGN0000000001";
    const d2 = "dsn_01TESTDESIGN0000000002";
    const d3 = "dsn_01TESTDESIGN0000000003";
    htmlByKey.set(`${d1}:scr-1`, "<html><body>v1</body></html>");
    htmlByKey.set(`${d2}:scr-1`, "<html><body>ok2</body></html>");
    htmlByKey.set(`${d3}:scr-1`, "<html><body>ok3</body></html>");

    svc.schedule(d1, {
      screenId: "scr-1",
      htmlRev: "rev1",
      viewport: { width: 1280, height: 800 },
    });
    await firstStartedPromise;

    // Supersede d1 while v1 capture is still running.
    htmlByKey.set(`${d1}:scr-1`, "<html><body>v2</body></html>");
    svc.schedule(d1, {
      screenId: "scr-1",
      htmlRev: "rev2",
      viewport: { width: 1280, height: 800 },
    });
    // Queue two more boards to test bounded concurrency = 2.
    svc.schedule(d2, {
      screenId: "scr-1",
      htmlRev: "revA",
      viewport: { width: 1280, height: 800 },
    });
    svc.schedule(d3, {
      screenId: "scr-1",
      htmlRev: "revB",
      viewport: { width: 1280, height: 800 },
    });

    releaseFirst();
    await svc.waitForIdle();

    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(callNum).toBeGreaterThanOrEqual(4);
    expect(svc.readThumbnail(d1)?.buffer.equals(PNG_B)).toBe(true);
    expect(svc.getMeta(d1)?.htmlRev).toBe("rev2");
    expect(svc.dir).toBe(path.resolve(dataDir, "ext", "designs", "thumbnails"));
    expect(fs.existsSync(path.join(dataDir, "designs"))).toBe(false);
    expect(updated).toContain(d1);
    expect(updated).toContain(d2);
    expect(updated).toContain(d3);

    await svc.stop();
  });

  it("falls back gracefully when renderer is unavailable or returns invalid bytes", async () => {
    const dataDir = makeTempDir("pf-thumb-fallback-");
    const warnings: string[] = [];
    const unavailable = new DesignThumbnailService({
      dataDir,
      renderer: null,
      readScreenHtml: async () => "<html/>",
      onUpdated: () => {},
      logger: (msg) => warnings.push(msg),
    });
    expect(unavailable.available).toBe(false);
    unavailable.schedule("dsn_01UNAVAIL0000000000001", {
      screenId: "scr-1",
      htmlRev: "r1",
      viewport: { width: 1280, height: 800 },
    });
    unavailable.schedule("dsn_01UNAVAIL0000000000002", {
      screenId: "scr-1",
      htmlRev: "r2",
      viewport: { width: 1280, height: 800 },
    });
    expect(warnings).toHaveLength(1);

    const invalid = new DesignThumbnailService({
      dataDir,
      renderer: async () => Buffer.from("not a png"),
      readScreenHtml: async () => "<html/>",
      onUpdated: () => {},
      logger: (msg) => warnings.push(msg),
    });
    invalid.schedule("dsn_01INVALID0000000000001", {
      screenId: "scr-1",
      htmlRev: "r1",
      viewport: { width: 1280, height: 800 },
    });
    await invalid.waitForIdle();
    expect(invalid.readThumbnail("dsn_01INVALID0000000000001")).toBeNull();
    expect(warnings.some((w) => w.includes("invalid PNG"))).toBe(true);
    await invalid.stop();
  });

  it("backfills missing thumbnails and skips up-to-date ones", async () => {
    const dataDir = makeTempDir("pf-thumb-backfill-");
    const captured: string[] = [];
    const svc = new DesignThumbnailService({
      dataDir,
      readScreenHtml: async (designId) => `<html><body>${designId}</body></html>`,
      onUpdated: () => {},
      renderer: async ({ html }) => {
        captured.push(html);
        return PNG_A;
      },
    });
    const designId = "dsn_01BACKFILL000000000001";
    const boards = [
      {
        id: designId,
        screens: [
          {
            id: "home",
            round: 1,
            title: "Home",
            viewport: { width: 1280, height: 800 },
            htmlRev: "hash1",
            version: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    ];
    svc.backfill(boards);
    await svc.waitForIdle();
    expect(captured).toHaveLength(1);

    // Calling backfill again with unchanged boards is a no-op.
    svc.backfill(boards);
    await svc.waitForIdle();
    expect(captured).toHaveLength(1);

    await svc.stop();
  });
});

describe("Designs HTTP thumbnail endpoint & store integration", () => {
  it("serves PNG thumbnails with ETag/304/cache-busting, updates on edit, and clears on delete", async () => {
    const dataDir = makeTempDir("pf-thumb-http-");
    const prevEnv = process.env["PITCHFORK_DESIGN_THUMBNAILS"];
    process.env["PITCHFORK_DESIGN_THUMBNAILS"] = "0";
    let daemon: Awaited<ReturnType<typeof startPitchforkDaemon>> | undefined;
    try {
      daemon = await startPitchforkDaemon({
        config: loadDaemonConfig({
          dataDir,
          port: 0,
          host: "127.0.0.1",
          apiToken: "test-token",
          defaultCwd: dataDir,
        }),
      });

      const store = designsStoreFor(daemon.runtime);
      let renderCount = 0;
      const customThumbs = new DesignThumbnailService({
        dataDir,
        readScreenHtml: (did, sid) => store.readScreenHtml(did, sid),
        onUpdated: (did) => daemon!.runtime.emitDesignsUpdated(did),
        renderer: async ({ html }) => {
          renderCount += 1;
          return html.includes("second") ? PNG_B : PNG_A;
        },
      });
      store.setThumbnails(customThumbs);

      // Replace the daemon-level singleton lookup via module helper by writing directly via custom service + store.
      const created = await store.designsCreate(
        {
          title: "Thumb Board",
          threadId: "main",
          rootThreadId: "main",
          wikiPaths: ["/root.md"],
        },
        "human",
      );

      const baseUrl = `http://127.0.0.1:${(daemon.server.address() as { port: number }).port}`;
      // Before any screens exist, no thumbnail metadata or HTTP body.
      const emptyRes = await fetch(
        `${baseUrl}/api/v1/designs/${encodeURIComponent(created.id)}/thumbnail`,
        { headers: { Authorization: "Bearer test-token" } },
      );
      expect(emptyRes.status).toBe(404);

      const badRes = await fetch(`${baseUrl}/api/v1/designs/not-a-design/thumbnail`, {
        headers: { Authorization: "Bearer test-token" },
      });
      expect(badRes.status).toBe(400);

      // Write screen v1 -> triggers async capture into ext/designs/thumbnails (not designs/ Git repo).
      await store.designsWriteScreen(
        {
          designId: created.id,
          screenId: "hero",
          title: "Hero",
          html: "<html><body>first</body></html>",
          viewport: { width: 1280, height: 800, preset: "desktop" },
        },
        "human",
      );
      await customThumbs.waitForIdle();
      expect(renderCount).toBe(1);

      const gitFiles = execFileSync("git", ["ls-files"], {
        cwd: path.join(dataDir, "designs"),
        encoding: "utf8",
      });
      expect(gitFiles).not.toContain(".png");

      const list = await store.designsList({});
      const summary = list.find((d) => d.id === created.id)!;
      expect(summary.thumbnailRev).toBeTruthy();
      expect(summary.thumbnailScreenId).toBe("hero");
      expect(summary.thumbnailUrl).toBe(buildThumbnailUrl(created.id, summary.thumbnailRev!));

      // Verify daemon serves PNG directly from disk sidecar via designThumbnailsFor(runtime).
      const thumbRes = await fetch(`${baseUrl}${summary.thumbnailUrl}`, {
        headers: { Authorization: "Bearer test-token" },
      });
      expect(thumbRes.status).toBe(200);
      expect(thumbRes.headers.get("content-type")).toBe("image/png");
      expect(thumbRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
      expect(thumbRes.headers.get("x-content-type-options")).toBe("nosniff");
      const etag = thumbRes.headers.get("etag");
      expect(etag).toBe(`"${summary.thumbnailRev}"`);
      const bytes = Buffer.from(await thumbRes.arrayBuffer());
      expect(bytes.equals(PNG_A)).toBe(true);

      // Unversioned URL uses no-cache for safe revalidation.
      const unversioned = await fetch(
        `${baseUrl}/api/v1/designs/${encodeURIComponent(created.id)}/thumbnail`,
        { headers: { Authorization: "Bearer test-token" } },
      );
      expect(unversioned.status).toBe(200);
      expect(unversioned.headers.get("cache-control")).toBe("private, no-cache");

      // Matching If-None-Match returns 304 Not Modified.
      const notMod = await fetch(`${baseUrl}${summary.thumbnailUrl}`, {
        headers: { Authorization: "Bearer test-token", "If-None-Match": etag! },
      });
      expect(notMod.status).toBe(304);

      // Updating the screen captures v2 and changes thumbnailRev + ETag live over HTTP.
      await store.designsWriteScreen(
        {
          designId: created.id,
          screenId: "hero",
          title: "Hero",
          html: "<html><body>second</body></html>",
          viewport: { width: 1280, height: 800, preset: "desktop" },
        },
        "human",
      );
      await customThumbs.waitForIdle();
      expect(renderCount).toBe(2);

      const v2Summary = (await store.designsList({})).find((d) => d.id === created.id)!;
      expect(v2Summary.thumbnailRev).toBeTruthy();
      expect(v2Summary.thumbnailRev).not.toBe(summary.thumbnailRev);

      const v2Res = await fetch(`${baseUrl}${v2Summary.thumbnailUrl}`, {
        headers: { Authorization: "Bearer test-token" },
      });
      expect(v2Res.status).toBe(200);
      expect(v2Res.headers.get("etag")).toBe(`"${v2Summary.thumbnailRev}"`);
      expect(Buffer.from(await v2Res.arrayBuffer()).equals(PNG_B)).toBe(true);

      // Deleting the last screen removes the thumbnail and HTTP returns 404.
      await store.designsDeleteScreen({ designId: created.id, screenId: "hero" }, "human");
      expect(customThumbs.getMeta(created.id)).toBeUndefined();
      const deletedRes = await fetch(`${baseUrl}${v2Summary.thumbnailUrl}`, {
        headers: { Authorization: "Bearer test-token" },
      });
      expect(deletedRes.status).toBe(404);

      await customThumbs.stop();
    } finally {
      await daemon?.close();
      if (prevEnv === undefined) delete process.env["PITCHFORK_DESIGN_THUMBNAILS"];
      else process.env["PITCHFORK_DESIGN_THUMBNAILS"] = prevEnv;
    }
  });

  it("reloads existing thumbnails cleanly after disposable SQLite deletion", async () => {
    const dataDir = makeTempDir("pf-thumb-reload-");
    const store1 = new DesignsStore(dataDir, () => {});
    const thumbs1 = new DesignThumbnailService({
      dataDir,
      readScreenHtml: (did, sid) => store1.readScreenHtml(did, sid),
      onUpdated: () => {},
      renderer: async () => PNG_A,
    });
    store1.setThumbnails(thumbs1);

    const created = await store1.designsCreate(
      {
        title: "Persist Board",
        threadId: "main",
        rootThreadId: "main",
        wikiPaths: ["/root.md"],
      },
      "human",
    );
    await store1.designsWriteScreen(
      {
        designId: created.id,
        screenId: "s1",
        html: "<html><body>persisted</body></html>",
      },
      "human",
    );
    await thumbs1.waitForIdle();
    const rev1 = (await store1.designsList({})).find((d) => d.id === created.id)?.thumbnailRev;
    expect(rev1).toBeTruthy();
    await thumbs1.stop();
    store1.close();

    // Delete disposable SQLite index.
    fs.rmSync(path.join(dataDir, "ext", "designs", "designs.db"), { force: true });

    const store2 = new DesignsStore(dataDir, () => {});
    const spyRenderer = vi.fn(async () => PNG_B);
    const thumbs2 = new DesignThumbnailService({
      dataDir,
      readScreenHtml: (did, sid) => store2.readScreenHtml(did, sid),
      onUpdated: () => {},
      renderer: spyRenderer,
    });
    store2.setThumbnails(thumbs2);
    const list2 = await store2.designsList({});
    expect(list2[0]?.thumbnailRev).toBe(rev1);
    thumbs2.backfill(list2);
    await thumbs2.waitForIdle();
    expect(spyRenderer).not.toHaveBeenCalled();

    await thumbs2.stop();
    store2.close();
  });

  it("drains cancelled captures immediately on stop() without hanging", async () => {
    const dataDir = makeTempDir("pf-thumb-stop-");
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const svc = new DesignThumbnailService({
      dataDir,
      readScreenHtml: async () => "<html><body>slow</body></html>",
      onUpdated: () => {},
      renderer: ({ signal }) =>
        new Promise<Buffer>((_, reject) => {
          started();
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    });

    svc.schedule("dsn_01STOPTEST000000000001", {
      screenId: "scr-1",
      htmlRev: "rev1",
      viewport: { width: 1280, height: 800 },
    });
    await startedPromise;

    const t0 = Date.now();
    await svc.stop();
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("writes revision-scoped PNGs atomically and unlinks superseded revisions", async () => {
    const dataDir = makeTempDir("pf-thumb-revfile-");
    const htmlByRev = new Map<string, string>();
    const svc = new DesignThumbnailService({
      dataDir,
      readScreenHtml: async () => htmlByRev.get("cur") ?? "<html><body>v1</body></html>",
      onUpdated: () => {},
      renderer: async ({ html }) => (html.includes("v2") ? PNG_B : PNG_A),
    });
    const id = "dsn_01REVFILE0000000000001";
    htmlByRev.set("cur", "<html><body>v1</body></html>");
    svc.schedule(id, { screenId: "hero", htmlRev: "r1", viewport: { width: 1280, height: 800 } });
    await svc.waitForIdle();
    const m1 = svc.getMeta(id)!;
    expect(m1.fileName).toBe(`${id}.${m1.thumbnailRev}.png`);
    expect(fs.existsSync(path.join(svc.dir, m1.fileName))).toBe(true);

    htmlByRev.set("cur", "<html><body>v2</body></html>");
    svc.schedule(id, { screenId: "hero", htmlRev: "r2", viewport: { width: 1280, height: 800 } });
    await svc.waitForIdle();
    const m2 = svc.getMeta(id)!;
    expect(m2.thumbnailRev).not.toBe(m1.thumbnailRev);
    expect(m2.fileName).toBe(`${id}.${m2.thumbnailRev}.png`);
    expect(fs.existsSync(path.join(svc.dir, m2.fileName))).toBe(true);
    expect(fs.existsSync(path.join(svc.dir, m1.fileName))).toBe(false);
    expect(svc.readThumbnail(id)?.buffer.equals(PNG_B)).toBe(true);
    await svc.stop();
  });

  it("escalates SIGTERM to SIGKILL on timeout and cleans up temp profile dirs", async () => {
    const fakeDir = makeTempDir("pf-thumb-sigkill-");
    const fakeBin = path.join(fakeDir, "stubborn-chrome.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}\nimport fs from "node:fs";\nconst arg = process.argv.find((a) => a.startsWith("--user-data-dir="));\nif (arg) fs.writeFileSync(${JSON.stringify(path.join(fakeDir, "profile-dir.txt"))}, arg.slice("--user-data-dir=".length));\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o755 },
    );
    const t0 = Date.now();
    await expect(
      captureHtmlToPng({
        html: "<html><body>hang</body></html>",
        width: 1280,
        height: 800,
        chromiumPath: fakeBin,
        timeoutMs: 120,
      }),
    ).rejects.toThrow(/timed out/i);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(500);
    expect(elapsed).toBeLessThan(3_000);
    const recordedProfileDir = fs
      .readFileSync(path.join(fakeDir, "profile-dir.txt"), "utf8")
      .trim();
    expect(fs.existsSync(recordedProfileDir)).toBe(false);
    expect(fs.existsSync(path.dirname(recordedProfileDir))).toBe(false);
  });

  it("preserves trimmed stderr in timeout rejection messages", async () => {
    const fakeDir = makeTempDir("pf-thumb-stderr-");
    const fakeBin = path.join(fakeDir, "noisy-chrome.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}\nprocess.stderr.write("  GPU process stalled on init\\n\\n");\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o755 },
    );
    await expect(
      captureHtmlToPng({
        html: "<html><body>hang</body></html>",
        width: 1280,
        height: 800,
        chromiumPath: fakeBin,
        timeoutMs: 120,
      }),
    ).rejects.toThrow("Headless Chromium screenshot timed out: GPU process stalled on init");
  });

  it("caps a single oversized stderr chunk to 4096 characters on timeout", async () => {
    const fakeDir = makeTempDir("pf-thumb-stderr-cap-");
    const fakeBin = path.join(fakeDir, "loud-chrome.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}\nprocess.stderr.write("x".repeat(32768));\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o755 },
    );
    const err = await captureHtmlToPng({
      html: "<html><body>hang</body></html>",
      width: 1280,
      height: 800,
      chromiumPath: fakeBin,
      timeoutMs: 120,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const prefix = "Headless Chromium screenshot timed out: ";
    const message = (err as Error).message;
    expect(message.startsWith(prefix)).toBe(true);
    const capturedStderr = message.slice(prefix.length);
    expect(capturedStderr.length).toBe(4096);
    expect(capturedStderr).toBe("x".repeat(4096));
  });

  const chromiumPath = findChromiumBinary();
  it.skipIf(!chromiumPath)(
    "captures a real PNG over ephemeral HTTP with header CSP and blocks scripts & raw loopback probes",
    async () => {
      let probeHits = 0;
      const probeServer = http.createServer((_req, res) => {
        probeHits += 1;
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(PNG_A);
      });
      await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
      const probePort = (probeServer.address() as { port: number }).port;
      try {
        // Give each headless Chromium capture extra headroom on contended 2-core CI runners.
        const captureTimeoutMs = 45_000;
        const cleanPng = await captureHtmlToPng({
          chromiumPath: chromiumPath!,
          width: 1280,
          height: 800,
          timeoutMs: captureTimeoutMs,
          html: `<!doctype html><html><head><style>body{margin:0;background:#1e242b;color:#f3f4f6;font-family:sans-serif;padding:48px}</style></head><body><h1>Real Thumbnail</h1></body></html>`,
        });
        const scriptedPng = await captureHtmlToPng({
          chromiumPath: chromiumPath!,
          width: 1280,
          height: 800,
          timeoutMs: captureTimeoutMs,
          html: `<!doctype html><html><head><style>body{margin:0;background:#1e242b;color:#f3f4f6;font-family:sans-serif;padding:48px}</style></head><body><h1>Real Thumbnail</h1><script>document.body.style.background='#ff0000';document.body.innerHTML='<h1>PWNED</h1>';</script></body></html>`,
        });
        const probePng = await captureHtmlToPng({
          chromiumPath: chromiumPath!,
          width: 1280,
          height: 800,
          timeoutMs: captureTimeoutMs,
          html: `<!doctype html><html><head><style>body{margin:0;background:#1e242b;color:#f3f4f6;font-family:sans-serif;padding:48px}</style></head><body><h1>Real Thumbnail</h1><img src="http://127.0.0.1:${probePort}/leak.png"></body></html>`,
        });
        expect(isPngBuffer(scriptedPng)).toBe(true);
        expect(scriptedPng.readUInt32BE(16)).toBe(1280);
        expect(scriptedPng.readUInt32BE(20)).toBe(800);
        expect(scriptedPng.equals(cleanPng)).toBe(true);
        expect(isPngBuffer(probePng)).toBe(true);
        expect(probeHits).toBe(0);
      } finally {
        probeServer.closeAllConnections?.();
        await new Promise<void>((resolve) => probeServer.close(() => resolve()));
      }
    },
    140_000,
  );
});
