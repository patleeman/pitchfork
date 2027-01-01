import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHttpPitchforkClient, loadDaemonConfig, startPitchforkDaemon } from "@pitchfork/cli";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pf-blob-range-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSyntheticMp4(payloadSize = 256): Buffer {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write("ftyp", 4, "ascii");
  ftyp.write("isom", 8, "ascii");
  ftyp.writeUInt32BE(512, 12);
  ftyp.write("isom", 16, "ascii");
  ftyp.write("mp41", 20, "ascii");
  const payload = Buffer.alloc(payloadSize);
  for (let i = 0; i < payloadSize; i++) payload[i] = i & 0xff;
  return Buffer.concat([ftyp, payload]);
}

function makeSyntheticWav(payloadSize = 128): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + payloadSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(8000, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(payloadSize, 40);
  const samples = Buffer.alloc(payloadSize, 0x80);
  return Buffer.concat([header, samples]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("blob HTTP Range serving & media MCP tools", () => {
  it("stores MP4 via visual_store and WAV via audio_store, and serves 200/206/416 Range responses + HEAD", async () => {
    const dataDir = makeTempDir();
    const providers = new ProviderRegistry();
    providers.register(new MockProviderAdapter("mock"));

    const daemon = await startPitchforkDaemon({
      config: loadDaemonConfig({
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: "test-token-range",
      }),
      providers,
      registerDiscovery: false,
      enableUnixSocket: false,
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
    });

    try {
      const client = createHttpPitchforkClient({
        baseUrl: daemon.baseUrl,
        apiToken: "test-token-range",
      });

      const mp4Bytes = makeSyntheticMp4(200);
      const wavBytes = makeSyntheticWav(128);
      const mp4Path = path.join(dataDir, "sample.mp4");
      const wavPath = path.join(dataDir, "sample.wav");
      fs.writeFileSync(mp4Path, mp4Bytes);
      fs.writeFileSync(wavPath, wavBytes);

      const storedVideo = (await client.mcpCallTool!("visual_store", { path: mp4Path })) as {
        kind: string;
        mimeType: string;
        blobHash: string;
        url: string;
      };
      expect(storedVideo.kind).toBe("video");
      expect(storedVideo.mimeType).toBe("video/mp4");
      expect(storedVideo.blobHash).toMatch(/^sha256:[0-9a-f]{64}$/);

      const storedAudio = (await client.mcpCallTool!("audio_store", { path: wavPath })) as {
        kind: string;
        mimeType: string;
        blobHash: string;
        url: string;
      };
      expect(storedAudio.kind).toBe("audio");
      expect(storedAudio.mimeType).toBe("audio/wav");

      const authHeaders = { Authorization: "Bearer test-token-range" };
      const videoUrl = `${daemon.baseUrl}${storedVideo.url}`;
      const audioUrl = `${daemon.baseUrl}${storedAudio.url}`;

      // Full GET advertises Accept-Ranges: bytes + sniffed Content-Type.
      const fullRes = await fetch(videoUrl, { headers: authHeaders });
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get("content-type")).toBe("video/mp4");
      expect(fullRes.headers.get("accept-ranges")).toBe("bytes");
      expect(fullRes.headers.get("content-length")).toBe(String(mp4Bytes.byteLength));
      expect(Buffer.from(await fullRes.arrayBuffer()).equals(mp4Bytes)).toBe(true);

      // Audio GET returns audio/wav + Accept-Ranges.
      const audioFull = await fetch(audioUrl, { headers: authHeaders });
      expect(audioFull.status).toBe(200);
      expect(audioFull.headers.get("content-type")).toBe("audio/wav");
      expect(audioFull.headers.get("accept-ranges")).toBe("bytes");

      // HEAD returns metadata without body.
      const headRes = await fetch(videoUrl, { method: "HEAD", headers: authHeaders });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("accept-ranges")).toBe("bytes");
      expect(headRes.headers.get("content-length")).toBe(String(mp4Bytes.byteLength));
      expect((await headRes.arrayBuffer()).byteLength).toBe(0);

      // Bounded 206 Partial Content.
      const partRes = await fetch(videoUrl, {
        headers: { ...authHeaders, Range: "bytes=24-43" },
      });
      expect(partRes.status).toBe(206);
      expect(partRes.headers.get("content-type")).toBe("video/mp4");
      expect(partRes.headers.get("accept-ranges")).toBe("bytes");
      expect(partRes.headers.get("content-range")).toBe(`bytes 24-43/${mp4Bytes.byteLength}`);
      expect(partRes.headers.get("content-length")).toBe("20");
      expect(Buffer.from(await partRes.arrayBuffer()).equals(mp4Bytes.subarray(24, 44))).toBe(true);

      // Open-ended range.
      const openRes = await fetch(videoUrl, {
        headers: { ...authHeaders, Range: "bytes=200-" },
      });
      expect(openRes.status).toBe(206);
      expect(openRes.headers.get("content-range")).toBe(
        `bytes 200-${mp4Bytes.byteLength - 1}/${mp4Bytes.byteLength}`,
      );
      expect(Buffer.from(await openRes.arrayBuffer()).equals(mp4Bytes.subarray(200))).toBe(true);

      // Suffix range.
      const suffixRes = await fetch(videoUrl, {
        headers: { ...authHeaders, Range: "bytes=-16" },
      });
      expect(suffixRes.status).toBe(206);
      expect(suffixRes.headers.get("content-range")).toBe(
        `bytes ${mp4Bytes.byteLength - 16}-${mp4Bytes.byteLength - 1}/${mp4Bytes.byteLength}`,
      );
      expect(
        Buffer.from(await suffixRes.arrayBuffer()).equals(
          mp4Bytes.subarray(mp4Bytes.byteLength - 16),
        ),
      ).toBe(true);

      // Invalid / out-of-bounds / multi-range -> 416.
      for (const badRange of ["bytes=999-1000", "bytes=10-5", "bytes=0-1, 4-5", "bytes=-0"]) {
        const res416 = await fetch(videoUrl, {
          headers: { ...authHeaders, Range: badRange },
        });
        expect(res416.status).toBe(416);
        expect(res416.headers.get("content-range")).toBe(`bytes */${mp4Bytes.byteLength}`);
      }
    } finally {
      await daemon.close();
    }
  });
});
