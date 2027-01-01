import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileBlobStore } from "@pitchfork/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectAudioMimeType,
  detectVisualMimeType,
  MAX_VISUAL_BYTES,
  parseByteRange,
  storeLocalAudioBlob,
  storeLocalVisualBlob,
} from "../src/visual-store.js";

// Minimal valid magic-byte fixtures (zero large committed binary assets).
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const TINY_WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from("VP8 ", "ascii"),
]);

function makeFtypBox(majorBrand: string, compatBrands: string[] = []): Buffer {
  const size = 16 + compatBrands.length * 4;
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(size, 0);
  buf.write("ftyp", 4, "ascii");
  buf.write(majorBrand, 8, "ascii");
  buf.writeUInt32BE(0, 12);
  compatBrands.forEach((b, i) => {
    buf.write(b, 16 + i * 4, "ascii");
  });
  return buf;
}

function makeEbmlHeader(docType: string, trailingPayload?: Buffer): Buffer {
  const docTypeBytes = Buffer.from(docType, "ascii");
  const versionElem = Buffer.from([0x42, 0x86, 0x81, 0x01]);
  const docTypeElem = Buffer.concat([
    Buffer.from([0x42, 0x82, 0x80 | docTypeBytes.length]),
    docTypeBytes,
  ]);
  const body = Buffer.concat([versionElem, docTypeElem]);
  const header = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | body.length]), body]);
  return trailingPayload ? Buffer.concat([header, trailingPayload]) : header;
}

function makeOggPage(payload: Buffer): Buffer {
  const header = Buffer.alloc(28);
  header.write("OggS", 0, "ascii");
  header[4] = 0x00; // version
  header[5] = 0x02; // BOS
  header[26] = 1; // 1 segment
  header[27] = payload.length;
  return Buffer.concat([header, payload]);
}

function makeId3WithTrailing(tagPayload: Buffer, trailing: Buffer): Buffer {
  const size = tagPayload.length;
  const header = Buffer.from([
    0x49,
    0x44,
    0x33,
    0x03,
    0x00,
    0x00,
    (size >> 21) & 0x7f,
    (size >> 14) & 0x7f,
    (size >> 7) & 0x7f,
    size & 0x7f,
  ]);
  return Buffer.concat([header, tagPayload, trailing]);
}

const TINY_MP4 = makeFtypBox("isom", ["isom", "iso2", "mp41"]);
const TINY_M4A = makeFtypBox("M4A ", ["M4A ", "isom"]);
const TINY_HEIC = makeFtypBox("heic", ["heic", "mif1"]);
const SPOOF_HEIC_WITH_ISOM = makeFtypBox("heic", ["mif1", "isom", "mp41"]);
const SPOOF_AVIF_WITH_ISOM = makeFtypBox("isom", ["avif", "mp41"]);
const TINY_WEBM = makeEbmlHeader("webm");
const FAKE_MKV = makeEbmlHeader("matroska");
const SPOOF_MKV_WITH_WEBM_PAYLOAD = makeEbmlHeader(
  "matroska",
  Buffer.from("segment payload mentions webm text", "ascii"),
);
const TINY_WAV = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WAVEfmt ", "ascii"),
]);
const TINY_MP3_FRAME = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]);
const TINY_MP3_ID3 = makeId3WithTrailing(Buffer.alloc(16, 0), TINY_MP3_FRAME);
const SPOOF_BARE_ID3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
const SPOOF_ID3_NO_AUDIO = makeId3WithTrailing(Buffer.alloc(16, 0), Buffer.from("<html></html>"));
const TINY_OGG_OPUS = makeOggPage(Buffer.from("OpusHead\x01\x02\x38\x01", "binary"));
const TINY_OGG_VORBIS = makeOggPage(
  Buffer.concat([Buffer.from([0x01]), Buffer.from("vorbis", "ascii"), Buffer.alloc(8, 0)]),
);
const TINY_OGG_FLAC = makeOggPage(
  Buffer.concat([Buffer.from([0x7f]), Buffer.from("FLAC", "ascii"), Buffer.alloc(8, 0)]),
);
const SPOOF_ZERO_OGG = Buffer.concat([Buffer.from("OggS", "ascii"), Buffer.alloc(24, 0)]);
const SPOOF_TEXT_OGG = makeOggPage(Buffer.from("not an audio stream", "ascii"));

describe("visual-store", () => {
  let tmpDir: string;
  let blobs: FileBlobStore;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-visual-store-"));
    blobs = new FileBlobStore(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("detects PNG, JPEG, WebP, MP4, and WebM magic bytes and rejects spoofs", () => {
    expect(detectVisualMimeType(TINY_PNG)).toBe("image/png");
    expect(detectVisualMimeType(TINY_JPEG)).toBe("image/jpeg");
    expect(detectVisualMimeType(TINY_WEBP)).toBe("image/webp");
    expect(detectVisualMimeType(TINY_MP4)).toBe("video/mp4");
    expect(detectVisualMimeType(TINY_WEBM)).toBe("video/webm");

    expect(detectVisualMimeType(TINY_M4A)).toBeNull();
    expect(detectVisualMimeType(TINY_HEIC)).toBeNull();
    // Spoof regression: HEIC/AVIF carrying an `isom` compatible brand MUST be rejected.
    expect(detectVisualMimeType(SPOOF_HEIC_WITH_ISOM)).toBeNull();
    expect(detectVisualMimeType(SPOOF_AVIF_WITH_ISOM)).toBeNull();
    // Spoof regression: Matroska EBML with "webm" in segment payload MUST be rejected.
    expect(detectVisualMimeType(FAKE_MKV)).toBeNull();
    expect(detectVisualMimeType(SPOOF_MKV_WITH_WEBM_PAYLOAD)).toBeNull();
    expect(detectVisualMimeType(TINY_WAV)).toBeNull();
    expect(
      detectVisualMimeType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")),
    ).toBeNull();
    expect(detectVisualMimeType(Buffer.from("GIF89a\x01\x00\x01\x00"))).toBeNull();
    expect(detectVisualMimeType(Buffer.from("not an image"))).toBeNull();
    // High bit set on 'R' (0x52 | 0x80 = 0xD2) must NOT pass as RIFF under strict byte checks.
    const highBitWebp = Buffer.concat([
      Buffer.from([0xd2, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00]),
      Buffer.from("WEBP", "ascii"),
      Buffer.from("VP8 ", "ascii"),
    ]);
    expect(detectVisualMimeType(highBitWebp)).toBeNull();
  });

  it("detects audio magic bytes strictly and rejects spoofed headers", () => {
    expect(detectAudioMimeType(TINY_M4A)).toBe("audio/mp4");
    expect(detectAudioMimeType(TINY_MP3_ID3)).toBe("audio/mpeg");
    expect(detectAudioMimeType(TINY_MP3_FRAME)).toBe("audio/mpeg");
    expect(detectAudioMimeType(TINY_WAV)).toBe("audio/wav");
    expect(detectAudioMimeType(TINY_OGG_OPUS)).toBe("audio/ogg");
    expect(detectAudioMimeType(TINY_OGG_VORBIS)).toBe("audio/ogg");
    expect(detectAudioMimeType(TINY_OGG_FLAC)).toBe("audio/ogg");
    expect(detectAudioMimeType(TINY_WEBM)).toBe("audio/webm");

    // Spoof regressions: bare ID3, ID3 without MPEG frame, zero OggS, text OggS, HEIC+isom, MKV+webm.
    expect(detectAudioMimeType(SPOOF_BARE_ID3)).toBeNull();
    expect(detectAudioMimeType(SPOOF_ID3_NO_AUDIO)).toBeNull();
    expect(detectAudioMimeType(SPOOF_ZERO_OGG)).toBeNull();
    expect(detectAudioMimeType(SPOOF_TEXT_OGG)).toBeNull();
    expect(detectAudioMimeType(SPOOF_HEIC_WITH_ISOM)).toBeNull();
    expect(detectAudioMimeType(SPOOF_MKV_WITH_WEBM_PAYLOAD)).toBeNull();

    expect(detectAudioMimeType(TINY_MP4)).toBeNull();
    expect(detectAudioMimeType(TINY_PNG)).toBeNull();
    expect(detectAudioMimeType(TINY_WEBP)).toBeNull();
    expect(detectAudioMimeType(FAKE_MKV)).toBeNull();
    expect(detectAudioMimeType(Buffer.from("OggS"))).toBeNull();
    expect(detectAudioMimeType(Buffer.from("<html>audio</html>"))).toBeNull();
  });

  it("stores images and motion clips with kind='image'|'video' and deduplicates repeats", () => {
    const pngPath = path.join(tmpDir, "shot.png");
    const jpgPath = path.join(tmpDir, "photo.jpg");
    const webpPath = path.join(tmpDir, "card.webp");
    const mp4Path = path.join(tmpDir, "clip.mp4");
    const webmPath = path.join(tmpDir, "clip.webm");
    fs.writeFileSync(pngPath, TINY_PNG);
    fs.writeFileSync(jpgPath, TINY_JPEG);
    fs.writeFileSync(webpPath, TINY_WEBP);
    fs.writeFileSync(mp4Path, TINY_MP4);
    fs.writeFileSync(webmPath, TINY_WEBM);

    const first = storeLocalVisualBlob(tmpDir, blobs, pngPath);
    expect(first.kind).toBe("image");
    expect(first.mimeType).toBe("image/png");
    expect(first.blobHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.created).toBe(true);
    expect(first.url).toBe(`/api/v1/blobs/${encodeURIComponent(first.blobHash)}`);
    expect(fs.existsSync(first.path)).toBe(true);

    const second = storeLocalVisualBlob(tmpDir, blobs, pngPath);
    expect(second.blobHash).toBe(first.blobHash);
    expect(second.created).toBe(false);

    expect(storeLocalVisualBlob(tmpDir, blobs, jpgPath).mimeType).toBe("image/jpeg");
    expect(storeLocalVisualBlob(tmpDir, blobs, webpPath).mimeType).toBe("image/webp");

    const mp4Stored = storeLocalVisualBlob(tmpDir, blobs, mp4Path);
    expect(mp4Stored.kind).toBe("video");
    expect(mp4Stored.mimeType).toBe("video/mp4");

    const webmStored = storeLocalVisualBlob(tmpDir, blobs, webmPath);
    expect(webmStored.kind).toBe("video");
    expect(webmStored.mimeType).toBe("video/webm");
  });

  it("stores audio files safely and rejects spoofed extensions", () => {
    const wavPath = path.join(tmpDir, "note.wav");
    const mp3Path = path.join(tmpDir, "note.mp3");
    const m4aPath = path.join(tmpDir, "note.m4a");
    const oggPath = path.join(tmpDir, "note.ogg");
    const spoofPath = path.join(tmpDir, "fake.mp3");
    fs.writeFileSync(wavPath, TINY_WAV);
    fs.writeFileSync(mp3Path, TINY_MP3_ID3);
    fs.writeFileSync(m4aPath, TINY_M4A);
    fs.writeFileSync(oggPath, TINY_OGG_OPUS);
    fs.writeFileSync(spoofPath, TINY_PNG);

    const wavStored = storeLocalAudioBlob(tmpDir, blobs, wavPath);
    expect(wavStored.kind).toBe("audio");
    expect(wavStored.mimeType).toBe("audio/wav");

    expect(storeLocalAudioBlob(tmpDir, blobs, mp3Path).mimeType).toBe("audio/mpeg");
    expect(storeLocalAudioBlob(tmpDir, blobs, m4aPath).mimeType).toBe("audio/mp4");
    expect(storeLocalAudioBlob(tmpDir, blobs, oggPath).mimeType).toBe("audio/ogg");
    expect(() => storeLocalAudioBlob(tmpDir, blobs, spoofPath)).toThrow(
      /Unsupported audio format/i,
    );
  });

  it("enforces per-kind size limits (12 MiB for images, 25 MiB for video)", () => {
    const oversizedImg = path.join(tmpDir, "huge.png");
    fs.writeFileSync(oversizedImg, Buffer.concat([TINY_PNG, Buffer.alloc(MAX_VISUAL_BYTES)]));
    expect(() => storeLocalVisualBlob(tmpDir, blobs, oversizedImg)).toThrow(/maximum size/i);

    const validMidVideo = path.join(tmpDir, "mid.mp4");
    fs.writeFileSync(validMidVideo, Buffer.concat([TINY_MP4, Buffer.alloc(MAX_VISUAL_BYTES)]));
    const stored = storeLocalVisualBlob(tmpDir, blobs, validMidVideo);
    expect(stored.kind).toBe("video");
    expect(stored.mimeType).toBe("video/mp4");
  });

  it("rejects empty files, invalid magic bytes, oversized images, directories, and NUL paths", () => {
    const emptyPath = path.join(tmpDir, "empty.png");
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    expect(() => storeLocalVisualBlob(tmpDir, blobs, emptyPath)).toThrow(/empty/i);

    const fakePng = path.join(tmpDir, "fake.png");
    fs.writeFileSync(fakePng, Buffer.from("<html><body>nope</body></html>"));
    expect(() => storeLocalVisualBlob(tmpDir, blobs, fakePng)).toThrow(/Unsupported visual media/i);

    const spoofMp4 = path.join(tmpDir, "fake.mp4");
    fs.writeFileSync(spoofMp4, Buffer.from("not really an mp4"));
    expect(() => storeLocalVisualBlob(tmpDir, blobs, spoofMp4)).toThrow(
      /Unsupported visual media/i,
    );

    const svgPath = path.join(tmpDir, "vector.svg");
    fs.writeFileSync(svgPath, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'));
    expect(() => storeLocalVisualBlob(tmpDir, blobs, svgPath)).toThrow(/Unsupported visual media/i);

    const bigPath = path.join(tmpDir, "big.png");
    fs.writeFileSync(bigPath, Buffer.concat([TINY_PNG, Buffer.alloc(1024)]));
    expect(() => storeLocalVisualBlob(tmpDir, blobs, bigPath, { maxBytes: 128 })).toThrow(
      /maximum size/i,
    );

    expect(() => storeLocalVisualBlob(tmpDir, blobs, tmpDir)).toThrow(/regular file/i);
    expect(() => storeLocalVisualBlob(tmpDir, blobs, `${fakePng}\0.png`)).toThrow(
      /Invalid file path/i,
    );
    expect(() => storeLocalVisualBlob(tmpDir, blobs, "   ")).toThrow(/required/i);
  });

  it("rejects symlinks and POSIX FIFOs immediately without blocking", () => {
    const targetPng = path.join(tmpDir, "real.png");
    fs.writeFileSync(targetPng, TINY_PNG);
    const linkPath = path.join(tmpDir, "link.png");
    fs.symlinkSync(targetPng, linkPath);
    expect(() => storeLocalVisualBlob(tmpDir, blobs, linkPath)).toThrow(/symlink/i);

    const targetWav = path.join(tmpDir, "real.wav");
    fs.writeFileSync(targetWav, TINY_WAV);
    const audioLink = path.join(tmpDir, "link.wav");
    fs.symlinkSync(targetWav, audioLink);
    expect(() => storeLocalAudioBlob(tmpDir, blobs, audioLink)).toThrow(/symlink/i);

    if (process.platform !== "win32") {
      const fifoPath = path.join(tmpDir, "pipe.png");
      execFileSync("mkfifo", [fifoPath]);
      const start = Date.now();
      expect(() => storeLocalVisualBlob(tmpDir, blobs, fifoPath)).toThrow(/regular file/i);
      expect(Date.now() - start).toBeLessThan(1500);
    }
  });

  it("parses HTTP byte Range headers safely and rejects invalid ranges", () => {
    expect(parseByteRange("bytes=0-9", 100)).toEqual({ kind: "ok", start: 0, end: 9 });
    expect(parseByteRange("bytes=90-999", 100)).toEqual({ kind: "ok", start: 90, end: 99 });
    expect(parseByteRange("bytes=50-", 100)).toEqual({ kind: "ok", start: 50, end: 99 });
    expect(parseByteRange("bytes=-10", 100)).toEqual({ kind: "ok", start: 90, end: 99 });
    expect(parseByteRange("bytes=-500", 100)).toEqual({ kind: "ok", start: 0, end: 99 });

    expect(parseByteRange("bytes=100-120", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=20-10", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=0-1, 4-5", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=-0", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=-", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("items=0-5", 100)).toEqual({ kind: "unsatisfiable" });
    expect(parseByteRange("bytes=0-5", 0)).toEqual({ kind: "unsatisfiable" });
  });
});
