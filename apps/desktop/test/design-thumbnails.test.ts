import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DesignThumbnail, isPortraitViewport } from "../src/components/DesignThumbnail";
import { FkdClient } from "../src/lib/api";
import { setClient } from "../src/lib/app/state";
import type { RawRequest, RawResponse, Transport } from "../src/lib/transport";
import type { DesignSummary } from "../src/lib/types";
import libraryTabSrc from "../src/tabs/LibraryTab.tsx?raw";
import { buildBaseLibraryItems } from "../src/tabs/LibraryTab";

function makePngBase64(): string {
  return "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
}

describe("Design thumbnails in Desktop Library", () => {
  it("classifies portrait vs landscape viewports cleanly", () => {
    expect(isPortraitViewport({ width: 390, height: 844 })).toBe(true);
    expect(isPortraitViewport({ width: 1280, height: 800 })).toBe(false);
    expect(isPortraitViewport({ width: 800, height: 800 })).toBe(false);
    expect(isPortraitViewport(undefined)).toBe(false);
    expect(isPortraitViewport({ width: 0, height: 800 })).toBe(false);
  });

  it("propagates thumbnail metadata and matching cover viewport in buildBaseLibraryItems", () => {
    const designs: DesignSummary[] = [
      {
        id: "dsn_mobile",
        title: "Mobile Flow",
        status: "active",
        rev: "rev1",
        updatedAt: "2026-12-30T12:00:00.000Z",
        rounds: [{ round: 1, title: "v1" }],
        screens: [
          {
            id: "desktop-overview",
            round: 1,
            title: "Desktop",
            viewport: { width: 1280, height: 800, preset: "desktop" },
            version: 1,
            updatedAt: "2026-12-30T11:00:00.000Z",
          },
          {
            id: "ios-home",
            round: 1,
            title: "iOS Home",
            viewport: { width: 390, height: 844, preset: "mobile" },
            version: 2,
            updatedAt: "2026-12-30T12:00:00.000Z",
          },
        ],
        openCommentCount: 0,
        draftCommentCount: 0,
        thumbnailUrl: "/api/v1/designs/dsn_mobile/thumbnail?v=abc12345",
        thumbnailRev: "abc12345",
        thumbnailScreenId: "ios-home",
      },
    ];
    const items = buildBaseLibraryItems([], designs);
    expect(items).toHaveLength(1);
    expect(items[0]?.thumbnailUrl).toBe("/api/v1/designs/dsn_mobile/thumbnail?v=abc12345");
    expect(items[0]?.thumbnailRev).toBe("abc12345");
    expect(items[0]?.thumbnailScreenId).toBe("ios-home");
    expect(items[0]?.thumbnailViewport).toEqual({ width: 390, height: 844 });
  });

  it("renders DesignThumbnail placeholder cleanly in both list and grid variants", () => {
    const listHtml = renderToStaticMarkup(
      createElement(DesignThumbnail, {
        designId: "dsn_empty",
        title: "Empty Board",
        variant: "list",
      }),
    );
    expect(listHtml).toContain('data-design-thumbnail="list"');
    expect(listHtml).toContain('data-design-thumbnail-state="placeholder"');
    expect(listHtml).not.toContain("<img");

    const gridHtml = renderToStaticMarkup(
      createElement(DesignThumbnail, {
        designId: "dsn_mobile",
        title: "Mobile Flow",
        variant: "grid",
        viewport: { width: 390, height: 844 },
      }),
    );
    expect(gridHtml).toContain('data-design-thumbnail="grid"');
    expect(gridHtml).toContain('data-design-thumbnail-orient="portrait"');
    expect(gridHtml).toContain("aspect-[16/10]");
  });

  it("wires DesignThumbnail into both Library List and Grid views without flashing loading state on refresh", () => {
    expect(libraryTabSrc).toContain("<DesignThumbnail");
    expect(libraryTabSrc).toContain('variant="list"');
    expect(libraryTabSrc).toContain('variant="grid"');
    expect(libraryTabSrc).toContain("if (!hasLoadedRef.current) setLoading(true);");
    expect(libraryTabSrc).not.toContain("border-l-");
  });

  it("fetches Design thumbnails with Bearer auth, caches per rev, rejects external URLs, and revokes on clear", async () => {
    const requests: RawRequest[] = [];
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let counter = 0;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:test/${++counter}`;
      createdUrls.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const transport: Transport = {
        async request(req: RawRequest): Promise<RawResponse> {
          requests.push(req);
          return {
            status: 200,
            body: "",
            bodyBase64: makePngBase64(),
            contentType: "image/png",
          };
        },
      };

      const client = new FkdClient({
        baseUrl: "http://127.0.0.1:4199",
        token: "secret-tok",
        transport,
      });

      const [a, b] = await Promise.all([
        client.fetchDesignThumbnailObjectUrl("dsn_1", "/api/v1/designs/dsn_1/thumbnail?v=r1", "r1"),
        client.fetchDesignThumbnailObjectUrl("dsn_1", "/api/v1/designs/dsn_1/thumbnail?v=r1", "r1"),
      ]);
      expect(a.url).toBe(b.url);
      expect(a.contentType).toBe("image/png");
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe("http://127.0.0.1:4199/api/v1/designs/dsn_1/thumbnail?v=r1");
      expect(requests[0]?.headers).toContainEqual(["Authorization", "Bearer secret-tok"]);

      // Different revision fetches a fresh image, ignores unsafe external thumbnailUrl,
      // and prunes/revokes the superseded revision for the same design.
      const c = await client.fetchDesignThumbnailObjectUrl(
        "dsn_1",
        "https://evil.example/steal.png",
        "r2",
      );
      expect(c.url).not.toBe(a.url);
      expect(requests).toHaveLength(2);
      expect(requests[1]?.url).toBe("http://127.0.0.1:4199/api/v1/designs/dsn_1/thumbnail?v=r2");
      expect(revokedUrls).toEqual([a.url]);

      client.clearThumbnailCache();
      expect(revokedUrls).toEqual([a.url, c.url]);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("revokes in-flight thumbnail URLs created after clearThumbnailCache and clears replaced clients", async () => {
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let counter = 0;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:inflight/${++counter}`;
      createdUrls.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let reqCount = 0;
      const transport: Transport = {
        async request(): Promise<RawResponse> {
          reqCount += 1;
          if (reqCount === 1) {
            await firstGate;
          }
          return {
            status: 200,
            body: "",
            bodyBase64: makePngBase64(),
            contentType: "image/png",
          };
        },
      };

      const clientA = new FkdClient({
        baseUrl: "http://127.0.0.1:4199",
        token: "tok-a",
        transport,
      });
      setClient(clientA);

      const inflight = clientA.fetchDesignThumbnailObjectUrl("dsn_race", undefined, "r1");
      // Replace client while request is in flight -> triggers clearThumbnailCache().
      const clientB = new FkdClient({
        baseUrl: "http://127.0.0.1:4200",
        token: "tok-b",
        transport,
      });
      setClient(clientB);

      releaseFirst();
      await expect(inflight).rejects.toThrow(/cache was cleared/i);
      expect(createdUrls).toEqual(["blob:inflight/1"]);
      expect(revokedUrls).toEqual(["blob:inflight/1"]);

      // Subsequent fetch on clientA must not reuse the invalidated entry.
      const fresh = await clientA.fetchDesignThumbnailObjectUrl("dsn_race", undefined, "r1");
      expect(fresh.url).toBe("blob:inflight/2");
      expect(reqCount).toBe(2);

      // Replacing clientA clean-ups via setClient should also work on a settled cache.
      clientA.clearThumbnailCache();
      expect(revokedUrls).toEqual(["blob:inflight/1", "blob:inflight/2"]);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("keeps newer revision intact and revokes late older revision on out-of-order completion", async () => {
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    let counter = 0;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const u = `blob:ooo/${++counter}`;
      createdUrls.push(u);
      return u;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      let releaseOld!: () => void;
      const oldGate = new Promise<void>((resolve) => {
        releaseOld = resolve;
      });
      let reqCount = 0;
      const transport: Transport = {
        async request(req: RawRequest): Promise<RawResponse> {
          reqCount += 1;
          if (req.url.includes("v=r1")) {
            await oldGate;
          }
          return {
            status: 200,
            body: "",
            bodyBase64: makePngBase64(),
            contentType: "image/png",
          };
        },
      };

      const client = new FkdClient({
        baseUrl: "http://127.0.0.1:4199",
        token: "tok",
        transport,
      });

      const oldPromise = client.fetchDesignThumbnailObjectUrl("dsn_ooo", undefined, "r1");
      const newResult = await client.fetchDesignThumbnailObjectUrl("dsn_ooo", undefined, "r2");
      expect(newResult.url).toBe("blob:ooo/1");
      expect(revokedUrls).toEqual([]);

      releaseOld();
      await expect(oldPromise).rejects.toThrow(/superseded/i);
      expect(createdUrls).toEqual(["blob:ooo/1", "blob:ooo/2"]);
      expect(revokedUrls).toEqual(["blob:ooo/2"]);

      // Newer revision remains cached and unrevoked.
      const cachedNew = await client.fetchDesignThumbnailObjectUrl("dsn_ooo", undefined, "r2");
      expect(cachedNew.url).toBe("blob:ooo/1");
      expect(reqCount).toBe(2);

      client.clearThumbnailCache();
      expect(revokedUrls).toEqual(["blob:ooo/2", "blob:ooo/1"]);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
