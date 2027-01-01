import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildPairingUri,
  discoverPairingEndpoints,
  encodeQrMatrix,
  type PairingInfo,
  parsePairingUri,
  type QrErrorCorrectionLevel,
  type QrMatrix,
  renderTerminalQr,
  startPitchforkDaemon,
} from "@pitchfork/cli";
import { ProviderRegistry } from "@pitchfork/runtime";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-pair-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

// Minimal GF(256) evaluator for verifying Reed-Solomon syndromes of encoded QR matrices
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]!;
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function polyEval(codeword: readonly number[], x: number): number {
  let y = 0;
  for (const coeff of codeword) {
    y = gfMul(y, x) ^ coeff;
  }
  return y;
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

const BLOCK_SPECS: Record<
  QrErrorCorrectionLevel,
  readonly { ec: number; g1b: number; g1d: number; g2b: number; g2d: number }[]
> = {
  L: [
    { ec: 7, g1b: 1, g1d: 19, g2b: 0, g2d: 0 },
    { ec: 10, g1b: 1, g1d: 34, g2b: 0, g2d: 0 },
    { ec: 15, g1b: 1, g1d: 55, g2b: 0, g2d: 0 },
    { ec: 20, g1b: 1, g1d: 80, g2b: 0, g2d: 0 },
    { ec: 26, g1b: 1, g1d: 108, g2b: 0, g2d: 0 },
    { ec: 18, g1b: 2, g1d: 68, g2b: 0, g2d: 0 },
    { ec: 20, g1b: 2, g1d: 78, g2b: 0, g2d: 0 },
    { ec: 24, g1b: 2, g1d: 97, g2b: 0, g2d: 0 },
    { ec: 30, g1b: 2, g1d: 116, g2b: 0, g2d: 0 },
    { ec: 18, g1b: 2, g1d: 68, g2b: 2, g2d: 69 },
  ],
  M: [
    { ec: 10, g1b: 1, g1d: 16, g2b: 0, g2d: 0 },
    { ec: 16, g1b: 1, g1d: 28, g2b: 0, g2d: 0 },
    { ec: 26, g1b: 1, g1d: 44, g2b: 0, g2d: 0 },
    { ec: 18, g1b: 2, g1d: 32, g2b: 0, g2d: 0 },
    { ec: 24, g1b: 2, g1d: 43, g2b: 0, g2d: 0 },
    { ec: 16, g1b: 4, g1d: 27, g2b: 0, g2d: 0 },
    { ec: 18, g1b: 4, g1d: 31, g2b: 0, g2d: 0 },
    { ec: 22, g1b: 2, g1d: 38, g2b: 2, g2d: 39 },
    { ec: 22, g1b: 3, g1d: 36, g2b: 2, g2d: 37 },
    { ec: 26, g1b: 4, g1d: 43, g2b: 1, g2d: 44 },
  ],
};

function decodeQrMatrixForTest(matrix: QrMatrix): {
  text: string;
  formatCopy1: number;
  formatCopy2: number;
} {
  const { size, version, modules } = matrix;

  // Read both copies of format information
  let formatCopy1 = 0;
  const c1Coords: [number, number][] = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  for (const [r, c] of c1Coords) formatCopy1 = (formatCopy1 << 1) | (modules[r]![c] ? 1 : 0);

  let formatCopy2 = 0;
  for (let i = 0; i <= 6; i++)
    formatCopy2 = (formatCopy2 << 1) | (modules[size - 1 - i]![8] ? 1 : 0);
  for (let i = 0; i <= 7; i++)
    formatCopy2 = (formatCopy2 << 1) | (modules[8]![size - 8 + i] ? 1 : 0);

  const unmaskedFormat = formatCopy1 ^ 0x5412;
  const eccBits = (unmaskedFormat >>> 13) & 0b11;
  const mask = (unmaskedFormat >>> 10) & 0b111;
  const ecc: QrErrorCorrectionLevel = eccBits === 0b01 ? "L" : "M";
  expect(formatCopy1).toBe(formatCopy2);
  expect(ecc).toBe(matrix.ecc);
  expect(mask).toBe(matrix.mask);

  // Build function-module map independently
  const isFn = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const markRect = (r0: number, c0: number, r1: number, c1: number) => {
    for (let r = Math.max(0, r0); r <= Math.min(size - 1, r1); r++) {
      for (let c = Math.max(0, c0); c <= Math.min(size - 1, c1); c++) {
        isFn[r]![c] = true;
      }
    }
  };
  markRect(0, 0, 8, 8);
  markRect(0, size - 8, 8, size - 1);
  markRect(size - 8, 0, size - 1, 8);
  const centers = ALIGNMENT_CENTERS[version - 1]!;
  for (const rc of centers) {
    for (const cc of centers) {
      if (isFn[rc]![cc]) continue;
      markRect(rc - 2, cc - 2, rc + 2, cc + 2);
    }
  }
  markRect(6, 0, 6, size - 1);
  markRect(0, 6, size - 1, 6);
  if (version >= 7) {
    markRect(0, size - 11, 5, size - 9);
    markRect(size - 11, 0, size - 9, 5);
  }

  // Extract raw bit stream in zig-zag order
  const bits: number[] = [];
  let upward = true;
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = rightCol - dc;
        if (isFn[r]![c]) continue;
        const dark = Boolean(modules[r]![c]) !== maskPredicate(mask, r, c);
        bits.push(dark ? 1 : 0);
      }
    }
    upward = !upward;
  }

  const codewords: number[] = [];
  for (let i = 0; i + 7 < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j]!;
    codewords.push(b);
  }

  const spec = BLOCK_SPECS[ecc][version - 1]!;
  const blockCount = spec.g1b + spec.g2b;
  const dataLens = [
    ...Array<number>(spec.g1b).fill(spec.g1d),
    ...Array<number>(spec.g2b).fill(spec.g2d),
  ];
  const dataBlocks = dataLens.map(() => [] as number[]);
  const eccBlocks = dataLens.map(() => [] as number[]);

  let idx = 0;
  const maxDataLen = Math.max(...dataLens);
  for (let col = 0; col < maxDataLen; col++) {
    for (let b = 0; b < blockCount; b++) {
      if (col < dataLens[b]!) {
        dataBlocks[b]!.push(codewords[idx++]!);
      }
    }
  }
  for (let col = 0; col < spec.ec; col++) {
    for (let b = 0; b < blockCount; b++) {
      eccBlocks[b]!.push(codewords[idx++]!);
    }
  }
  expect(idx).toBe(codewords.length);

  // Verify every Reed-Solomon block has zero syndrome at alpha^0 .. alpha^(ec-1)
  for (let b = 0; b < blockCount; b++) {
    const fullBlock = [...dataBlocks[b]!, ...eccBlocks[b]!];
    for (let s = 0; s < spec.ec; s++) {
      expect(polyEval(fullBlock, GF_EXP[s]!)).toBe(0);
    }
  }

  // Decode byte-mode payload
  const dataBits: number[] = [];
  for (const byte of dataBlocks.flat()) {
    for (let i = 7; i >= 0; i--) dataBits.push((byte >>> i) & 1);
  }
  const readBits = (pos: number, count: number): number => {
    let val = 0;
    for (let i = 0; i < count; i++) val = (val << 1) | dataBits[pos + i]!;
    return val;
  };
  expect(readBits(0, 4)).toBe(0b0100);
  const lenBits = version <= 9 ? 8 : 16;
  const len = readBits(4, lenBits);
  const payload = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    payload[i] = readBits(4 + lenBits + i * 8, 8);
  }
  return {
    text: new TextDecoder().decode(payload),
    formatCopy1,
    formatCopy2,
  };
}

function assertFinderPattern(matrix: QrMatrix, top: number, left: number): void {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      const expected =
        r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4);
      expect(matrix.modules[top + r]![left + c], `finder(${top},${left}) @ ${r},${c}`).toBe(
        expected,
      );
    }
  }
}

describe("pairing URI", () => {
  it("round-trips with name and token", () => {
    const uri = buildPairingUri({
      url: "http://example.ts.net:4790/",
      hostName: "example-host",
      token: "tok_abc+123/xyz=",
    });
    expect(uri).toBe(
      "pitchfork://pair?url=http%3A%2F%2Fexample.ts.net%3A4790&name=example-host&token=tok_abc%2B123%2Fxyz%3D",
    );
    expect(parsePairingUri(uri)).toEqual({
      url: "http://example.ts.net:4790",
      hostName: "example-host",
      token: "tok_abc+123/xyz=",
    });
  });

  it("omits token and name when absent or blank", () => {
    const uri = buildPairingUri({
      url: "https://example.ts.net:4790",
      hostName: "   ",
      token: "",
    });
    expect(uri).toBe("pitchfork://pair?url=https%3A%2F%2Fexample.ts.net%3A4790");
    expect(parsePairingUri(uri)).toEqual({
      url: "https://example.ts.net:4790",
    });
  });

  it("rejects invalid schemes, hosts, and missing or bad target URLs", () => {
    expect(() => parsePairingUri("https://pair?url=http%3A%2F%2Fexample.com")).toThrow(/scheme/i);
    expect(() => parsePairingUri("pitchfork://other?url=http%3A%2F%2Fexample.com")).toThrow(
      /host/i,
    );
    expect(() => parsePairingUri("pitchfork://pair/extra?url=http%3A%2F%2Fexample.com")).toThrow(
      /path/i,
    );
    expect(() => parsePairingUri("pitchfork://pair?name=example")).toThrow(/url/i);
    expect(() => parsePairingUri("pitchfork://pair?url=ftp%3A%2F%2Fexample.com")).toThrow(/http/i);
    expect(() => parsePairingUri("not-a-uri")).toThrow();
    expect(() => buildPairingUri({ url: "ftp://example.com" })).toThrow(/http/i);
  });
});

describe("QR encoder and terminal renderer", () => {
  const sampleUri = "pitchfork://pair?url=http%3A%2F%2Fexample.ts.net%3A4790&name=example";

  it("produces a valid, deterministic QR matrix for the sample pairing URI", () => {
    const m1 = encodeQrMatrix(sampleUri, "M");
    const m2 = encodeQrMatrix(sampleUri, "M");
    expect(m1).toEqual(m2);
    expect(m1.size).toBe(17 + 4 * m1.version);

    // Finder patterns at all three corners
    assertFinderPattern(m1, 0, 0);
    assertFinderPattern(m1, 0, m1.size - 7);
    assertFinderPattern(m1, m1.size - 7, 0);

    // Fixed dark module
    expect(m1.modules[4 * m1.version + 9]![8]).toBe(true);

    // Timing patterns alternate dark/light
    for (let i = 8; i < m1.size - 8; i++) {
      expect(m1.modules[6]![i]).toBe(i % 2 === 0);
      expect(m1.modules[i]![6]).toBe(i % 2 === 0);
    }

    // Round-trip decode + Reed-Solomon syndrome verification
    const decoded = decodeQrMatrixForTest(m1);
    expect(decoded.text).toBe(sampleUri);
  });

  it("decodes cleanly with zero RS syndromes across Versions 1, 7, and 10", () => {
    const samples: Array<[string, QrErrorCorrectionLevel, number]> = [
      ["hi", "M", 1],
      ["a".repeat(115), "M", 7], // exercises version information BCH blocks
      ["b".repeat(205), "M", 10], // exercises 16-bit byte length indicator
      ["c".repeat(260), "L", 10], // exercises V10 level L mixed RS block groups
    ];
    for (const [text, ecc, expectedVersion] of samples) {
      const matrix = encodeQrMatrix(text, ecc);
      expect(matrix.version).toBe(expectedVersion);
      assertFinderPattern(matrix, 0, 0);
      assertFinderPattern(matrix, 0, matrix.size - 7);
      assertFinderPattern(matrix, matrix.size - 7, 0);
      expect(decodeQrMatrixForTest(matrix).text).toBe(text);
    }
  });

  it("renders crisp UTF-8 half-blocks with a 2-module quiet zone", () => {
    const matrix = encodeQrMatrix(sampleUri, "M");
    const rendered = renderTerminalQr(sampleUri);
    const lines = rendered.split("\n");
    const expectedWidth = matrix.size + 4;
    const expectedRows = Math.ceil((matrix.size + 4) / 2);

    expect(lines.length).toBe(expectedRows);
    for (const line of lines) {
      expect(line.length).toBe(expectedWidth);
      expect(line).toMatch(/^[▀▄█ ]+$/);
    }
    // Top quiet zone row (2 light modules stacked) is solid █
    expect(lines[0]).toBe("█".repeat(expectedWidth));
    // Left and right 2-module quiet zone columns on every row are █
    for (const line of lines) {
      expect(line.startsWith("██")).toBe(true);
      expect(line.endsWith("██")).toBe(true);
    }
    // Deterministic across invocations
    expect(renderTerminalQr(sampleUri)).toBe(rendered);
  });
});

describe("discoverPairingEndpoints and GET /api/v1/pair", () => {
  it("prefers overrideUrl and omits token when apiToken is absent", async () => {
    const info = await discoverPairingEndpoints({
      config: { host: "127.0.0.1", port: 0 },
      boundPort: 4799,
      overrideUrl: "https://example.ts.net:4790/",
    });
    expect(info.transport).toBe("configured");
    expect(info.url).toBe("https://example.ts.net:4790");
    expect(info.requiresToken).toBe(false);
    expect(info.uri).not.toContain("token=");
    const parsed = parsePairingUri(info.uri);
    expect(parsed.url).toBe("https://example.ts.net:4790");
    expect(parsed.token).toBeUndefined();
    expect(info.candidates.find((c) => c.recommended)?.url).toBe("https://example.ts.net:4790");
  });

  it("serves GET /api/v1/pair without apiToken (with and without ?url=)", async () => {
    const dataDir = makeTempDir();
    const daemon = await startPitchforkDaemon({
      config: {
        dataDir,
        host: "127.0.0.1",
        port: 0,
        defaultProvider: "test",
        maxDepth: 4,
        maxActiveThreads: 8,
        maxDescendantsPerTree: 16,
        sshHosts: {},
      },
      providers: new ProviderRegistry(),
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
    });
    try {
      const resDefault = await fetch(`${daemon.baseUrl}/api/v1/pair`);
      expect(resDefault.status).toBe(200);
      const infoDefault = (await resDefault.json()) as PairingInfo;
      expect(infoDefault.requiresToken).toBe(false);
      expect(infoDefault.uri).not.toContain("token=");
      expect(infoDefault.candidates.length).toBeGreaterThan(0);
      expect(infoDefault.candidates.filter((c) => c.recommended)).toHaveLength(1);
      expect(parsePairingUri(infoDefault.uri).url).toBe(infoDefault.url);

      const override = "http://example.ts.net:4790";
      const resOverride = await fetch(
        `${daemon.baseUrl}/api/v1/pair?url=${encodeURIComponent(override)}`,
      );
      expect(resOverride.status).toBe(200);
      const infoOverride = (await resOverride.json()) as PairingInfo;
      expect(infoOverride.transport).toBe("configured");
      expect(infoOverride.url).toBe(override);
      expect(infoOverride.requiresToken).toBe(false);
      expect(parsePairingUri(infoOverride.uri).url).toBe(override);

      const resBad = await fetch(`${daemon.baseUrl}/api/v1/pair?url=not-a-url`);
      expect(resBad.status).toBe(400);
    } finally {
      await daemon.close();
    }
  });

  it("protects GET /api/v1/pair with apiToken and embeds token in pairing URI", async () => {
    const dataDir = makeTempDir();
    const token = "secret-pairing-test-token";
    const daemon = await startPitchforkDaemon({
      config: {
        dataDir,
        host: "127.0.0.1",
        port: 0,
        apiToken: token,
        defaultProvider: "test",
        maxDepth: 4,
        maxActiveThreads: 8,
        maxDescendantsPerTree: 16,
        sshHosts: {},
      },
      providers: new ProviderRegistry(),
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
    });
    try {
      const unauth = await fetch(`${daemon.baseUrl}/api/v1/pair`);
      expect(unauth.status).toBe(401);

      const override = "https://example.ts.net:4790";
      const authed = await fetch(
        `${daemon.baseUrl}/api/v1/pair?url=${encodeURIComponent(override)}`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      expect(authed.status).toBe(200);
      const info = (await authed.json()) as PairingInfo;
      expect(info.requiresToken).toBe(true);
      expect(info.transport).toBe("configured");
      expect(info.url).toBe(override);
      const parsed = parsePairingUri(info.uri);
      expect(parsed.url).toBe(override);
      expect(parsed.token).toBe(token);
      expect(parsed.hostName).toBe(info.hostName);
    } finally {
      await daemon.close();
    }
  });
});
