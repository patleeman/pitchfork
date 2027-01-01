import { describe, expect, it } from "vitest";
import { FkdClient } from "../src/lib/api";
import {
  buildFallbackPairingInfo,
  buildPairingUri,
  encodeQrMatrix,
  inferPairingTransport,
  isLoopbackUrl,
  mergePairingInfo,
  normalizePairingBaseUrl,
  type PairingInfo,
  qrMatrixToPath,
  renderQrSvg,
} from "../src/lib/qr";
import type { Transport } from "../src/lib/transport";

const EXPECTED_FINDER: boolean[][] = [
  [true, true, true, true, true, true, true],
  [true, false, false, false, false, false, true],
  [true, false, true, true, true, false, true],
  [true, false, true, true, true, false, true],
  [true, false, true, true, true, false, true],
  [true, false, false, false, false, false, true],
  [true, true, true, true, true, true, true],
];

function expectFinderAt(modules: boolean[][], top: number, left: number): void {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      expect(modules[top + r]?.[left + c]).toBe(EXPECTED_FINDER[r]?.[c]);
    }
  }
}

function expectSeparatorAroundFinders(modules: boolean[][], size: number): void {
  // Top-left separator.
  for (let i = 0; i < 8; i++) {
    expect(modules[7]?.[i]).toBe(false);
    expect(modules[i]?.[7]).toBe(false);
  }
  // Top-right separator.
  for (let i = 0; i < 8; i++) {
    expect(modules[7]?.[size - 8 + i]).toBe(false);
    expect(modules[i]?.[size - 8]).toBe(false);
  }
  // Bottom-left separator.
  for (let i = 0; i < 8; i++) {
    expect(modules[size - 8]?.[i]).toBe(false);
    expect(modules[size - 8 + i]?.[7]).toBe(false);
  }
}

describe("QR code encoder", () => {
  it("produces valid square matrices with 7x7 finder patterns, timing, dark module, and SVG quiet zone", () => {
    const payloads = [
      "pitchfork://pair?url=http%3A%2F%2F127.0.0.1%3A4790",
      "pitchfork://pair?url=https%3A%2F%2Fworkstation.example.ts.net%3A4790&name=workstation",
      "pitchfork://pair?url=https%3A%2F%2Fworkstation.example-tailnet.ts.net%3A4790&name=workstation-01&token=pfk_0123456789abcdef0123456789abcdef0123456789abcdef",
      "a", // V1
      "0123456789abcdefghijklmnopqrstuvwxyz", // V3
      "x".repeat(122), // V7 (version info blocks)
      "x".repeat(213), // V10 max byte capacity for ECC M
    ];

    for (const payload of payloads) {
      const matrix = encodeQrMatrix(payload);
      expect(matrix.version).toBeGreaterThanOrEqual(1);
      expect(matrix.version).toBeLessThanOrEqual(10);
      expect(matrix.size).toBe(17 + matrix.version * 4);
      expect(matrix.modules.length).toBe(matrix.size);
      for (const row of matrix.modules) {
        expect(row.length).toBe(matrix.size);
      }

      expectFinderAt(matrix.modules, 0, 0);
      expectFinderAt(matrix.modules, 0, matrix.size - 7);
      expectFinderAt(matrix.modules, matrix.size - 7, 0);
      expectSeparatorAroundFinders(matrix.modules, matrix.size);

      // Fixed dark module at (4*version + 9, 8) = (size - 8, 8).
      expect(matrix.modules[matrix.size - 8]?.[8]).toBe(true);

      // Timing patterns alternate along row 6 and col 6.
      for (let i = 8; i < matrix.size - 8; i++) {
        expect(matrix.modules[6]?.[i]).toBe(i % 2 === 0);
        expect(matrix.modules[i]?.[6]).toBe(i % 2 === 0);
      }

      // SVG renderer includes full quiet-zone padding in viewBox.
      const quietZone = 4;
      const total = matrix.size + quietZone * 2;
      const svg = renderQrSvg(matrix, { quietZone, moduleSize: 4 });
      expect(svg).toContain(`viewBox="0 0 ${total} ${total}"`);
      expect(svg).toContain(`width="${total * 4}"`);
      expect(svg).toContain('<rect width="');
      expect(svg).toContain('fill="#ffffff"');
      expect(svg).toContain('<path d="');

      // Every path command stays strictly inside the quiet-zone bounds.
      const path = qrMatrixToPath(matrix, quietZone);
      const matches = [...path.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)];
      expect(matches.length).toBeGreaterThan(0);
      for (const m of matches) {
        const x = Number(m[1]);
        const y = Number(m[2]);
        const w = Number(m[3]);
        expect(x).toBeGreaterThanOrEqual(quietZone);
        expect(y).toBeGreaterThanOrEqual(quietZone);
        expect(x + w).toBeLessThanOrEqual(quietZone + matrix.size);
        expect(y + 1).toBeLessThanOrEqual(quietZone + matrix.size);
      }
    }
  });

  it("throws a clear error when payload exceeds Version 10-M byte capacity", () => {
    expect(() => encodeQrMatrix("x".repeat(214))).toThrow(/exceeds Version 10-M capacity/i);
  });

  it("encodes UTF-8 payloads cleanly", () => {
    const matrix = encodeQrMatrix(
      buildPairingUri({
        url: "https://server.example.ts.net:4790",
        hostName: "studio desk",
        token: "tok_abc123",
      }),
    );
    expect(matrix.size).toBeGreaterThanOrEqual(21);
  });

  it("matches ISO/IEC 18004 format/version tables and round-trip decodes with zero RS syndromes (V1–V10)", () => {
    // Official ISO/IEC 18004 Table C.1 format strings for ECC Level M (masks 0..7).
    const ISO_FORMAT_M = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0];
    // Official ISO/IEC 18004 Table D.1 version info strings for V7–V10.
    const ISO_VERSION_INFO: Record<number, number> = {
      7: 0x07c94,
      8: 0x085bc,
      9: 0x09a99,
      10: 0x0a4d3,
    };
    const ALIGN: Record<number, number[]> = {
      1: [],
      2: [6, 18],
      3: [6, 22],
      4: [6, 26],
      5: [6, 30],
      6: [6, 34],
      7: [6, 22, 38],
      8: [6, 24, 42],
      9: [6, 26, 46],
      10: [6, 28, 50],
    };
    const SPECS: Record<number, [number, number, number, number, number]> = {
      1: [10, 1, 16, 0, 0],
      2: [16, 1, 28, 0, 0],
      3: [26, 1, 44, 0, 0],
      4: [18, 2, 32, 0, 0],
      5: [24, 2, 43, 0, 0],
      6: [16, 4, 27, 0, 0],
      7: [18, 4, 31, 0, 0],
      8: [22, 2, 38, 2, 39],
      9: [22, 3, 36, 2, 37],
      10: [26, 4, 43, 1, 44],
    };
    // GF(256) exp/log tables for Reed-Solomon syndrome checks.
    const gfExp = new Uint8Array(512);
    const gfLog = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i++) {
      gfExp[i] = x;
      gfLog[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) gfExp[i] = gfExp[i - 255] ?? 0;

    const evalPoly = (cw: number[], pt: number): number => {
      let acc = 0;
      for (const byte of cw) {
        acc = acc === 0 ? 0 : (gfExp[(gfLog[acc] ?? 0) + (gfLog[pt] ?? 0)] ?? 0);
        acc ^= byte;
      }
      return acc;
    };

    const maskBit = (mask: number, r: number, c: number): boolean => {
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
        default:
          return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      }
    };

    // Representative payload lengths spanning every version V1 through V10.
    const samples: [number, string][] = [
      [1, "hello-qr"],
      [2, "https://a.ts.net:4790"],
      [3, "pitchfork://pair?url=http%3A%2F%2F1.2.3.4"],
      [4, "pitchfork://pair?url=https%3A%2F%2Fbox.ts.net%3A4790"],
      [5, "pitchfork://pair?url=https%3A%2F%2Fbox.example.ts.net%3A4790&name=box"],
      [
        6,
        "pitchfork://pair?url=https%3A%2F%2Fbox.example.ts.net%3A4790&name=box&token=0123456789abcdef",
      ],
      [
        7,
        "pitchfork://pair?url=https%3A%2F%2Fbox.example.ts.net%3A4790&name=my-host&token=0123456789abcdef0123456789abcdef",
      ],
      [8, `pitchfork://pair?url=https%3A%2F%2Fbox.example.ts.net%3A4790&token=${"a".repeat(80)}`],
      [9, `pitchfork://pair?url=https%3A%2F%2Fbox.example.ts.net%3A4790&token=${"b".repeat(110)}`],
      [10, `pitchfork://pair?url=https%3A%2F%2Fbox.example.ts.net%3A4790&token=${"c".repeat(140)}`],
    ];

    for (const [expectedVersion, payload] of samples) {
      const m = encodeQrMatrix(payload);
      expect(m.version).toBe(expectedVersion);
      const { size, modules } = m;

      // Read both copies of 15-bit format info and verify they match each other & ISO Table C.1.
      const copy1Pos: [number, number][] = [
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
      let fmt1 = 0;
      for (const [r, c] of copy1Pos) fmt1 = (fmt1 << 1) | (modules[r]?.[c] ? 1 : 0);
      let fmt2 = 0;
      for (let i = 0; i < 7; i++) fmt2 = (fmt2 << 1) | (modules[size - 1 - i]?.[8] ? 1 : 0);
      for (let i = 0; i < 8; i++) fmt2 = (fmt2 << 1) | (modules[8]?.[size - 8 + i] ? 1 : 0);
      expect(fmt1).toBe(fmt2);
      const mask = ISO_FORMAT_M.indexOf(fmt1);
      expect(mask).toBeGreaterThanOrEqual(0);

      // Verify both copies of 18-bit version info for V7–V10.
      if (m.version >= 7) {
        let v1 = 0;
        let v2 = 0;
        for (let i = 17; i >= 0; i--) {
          const a = size - 11 + (i % 3);
          const b = Math.floor(i / 3);
          v1 = (v1 << 1) | (modules[a]?.[b] ? 1 : 0);
          v2 = (v2 << 1) | (modules[b]?.[a] ? 1 : 0);
        }
        expect(v1).toBe(ISO_VERSION_INFO[m.version]);
        expect(v2).toBe(ISO_VERSION_INFO[m.version]);
      }

      // Build function mask to extract zig-zag codeword stream.
      const isFn = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
      const markRect = (r0: number, c0: number, h: number, w: number) => {
        for (let r = r0; r < r0 + h; r++) {
          for (let c = c0; c < c0 + w; c++) {
            const row = isFn[r];
            if (row && c >= 0 && c < size) row[c] = true;
          }
        }
      };
      markRect(0, 0, 9, 9);
      markRect(0, size - 8, 9, 8);
      markRect(size - 8, 0, 8, 9);
      for (let i = 0; i < size; i++) {
        const row6 = isFn[6];
        if (row6) row6[i] = true;
        const rowI = isFn[i];
        if (rowI) rowI[6] = true;
      }
      const centers = ALIGN[m.version] ?? [];
      for (let i = 0; i < centers.length; i++) {
        for (let j = 0; j < centers.length; j++) {
          if (
            (i === 0 && j === 0) ||
            (i === 0 && j === centers.length - 1) ||
            (i === centers.length - 1 && j === 0)
          ) {
            continue;
          }
          markRect((centers[i] ?? 0) - 2, (centers[j] ?? 0) - 2, 5, 5);
        }
      }
      if (m.version >= 7) {
        markRect(size - 11, 0, 3, 6);
        markRect(0, size - 11, 6, 3);
      }

      // Extract raw unmasked bits in zig-zag order.
      const rawBits: number[] = [];
      let upward = true;
      for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let step = 0; step < size; step++) {
          const r = upward ? size - 1 - step : step;
          for (let dx = 0; dx < 2; dx++) {
            const c = right - dx;
            if (isFn[r]?.[c]) continue;
            const mod = modules[r]?.[c] ?? false;
            rawBits.push((maskBit(mask, r, c) ? !mod : mod) ? 1 : 0);
          }
        }
        upward = !upward;
      }

      const spec = SPECS[m.version];
      if (!spec) throw new Error(`Missing spec for version ${m.version}`);
      const [eccPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw] = spec;
      const totalBlocks = g1Blocks + g2Blocks;
      const totalDataCw = g1Blocks * g1DataCw + g2Blocks * g2DataCw;
      const totalCw = totalDataCw + totalBlocks * eccPerBlock;

      // Exact codeword capacity match against matrix free bits!
      expect(Math.floor(rawBits.length / 8)).toBe(totalCw);

      const cw: number[] = [];
      for (let i = 0; i < totalCw; i++) {
        let b = 0;
        for (let j = 0; j < 8; j++) b = (b << 1) | (rawBits[i * 8 + j] ?? 0);
        cw.push(b);
      }

      // De-interleave data and ECC blocks.
      const dataBlocks: number[][] = Array.from({ length: totalBlocks }, () => []);
      const eccBlocks: number[][] = Array.from({ length: totalBlocks }, () => []);
      const maxLen = Math.max(g1DataCw, g2DataCw);
      let idx = 0;
      for (let col = 0; col < maxLen; col++) {
        for (let b = 0; b < totalBlocks; b++) {
          const cap = b < g1Blocks ? g1DataCw : g2DataCw;
          const val = cw[idx];
          if (col < cap && val !== undefined) {
            dataBlocks[b]?.push(val);
            idx++;
          }
        }
      }
      for (let col = 0; col < eccPerBlock; col++) {
        for (let b = 0; b < totalBlocks; b++) {
          const val = cw[idx];
          if (val !== undefined) {
            eccBlocks[b]?.push(val);
            idx++;
          }
        }
      }

      // Verify EVERY Reed-Solomon syndrome S_j = P(alpha^j) == 0 for every block!
      for (let b = 0; b < totalBlocks; b++) {
        const block = [...(dataBlocks[b] ?? []), ...(eccBlocks[b] ?? [])];
        for (let s = 0; s < eccPerBlock; s++) {
          expect(evalPoly(block, gfExp[s] ?? 0)).toBe(0);
        }
      }

      // Decode byte-mode stream and verify exact payload equality.
      const dataStream = dataBlocks.flat();
      const dataBits: number[] = [];
      for (const byte of dataStream) {
        for (let i = 7; i >= 0; i--) dataBits.push((byte >>> i) & 1);
      }
      const readBits = (pos: number, len: number) => {
        let v = 0;
        for (let i = 0; i < len; i++) v = (v << 1) | (dataBits[pos + i] ?? 0);
        return v;
      };
      expect(readBits(0, 4)).toBe(0b0100); // Byte mode
      const countLen = m.version <= 9 ? 8 : 16;
      const byteLen = readBits(4, countLen);
      const outBytes = new Uint8Array(byteLen);
      for (let i = 0; i < byteLen; i++) {
        outBytes[i] = readBits(4 + countLen + i * 8, 8);
      }
      expect(new TextDecoder().decode(outBytes)).toBe(payload);
    }
  });
});

describe("pairing URI & fallback helpers", () => {
  it("normalizes trailing slashes and omits blank optional query params", () => {
    expect(normalizePairingBaseUrl("  https://host.example.ts.net:4790///  ")).toBe(
      "https://host.example.ts.net:4790",
    );

    expect(
      buildPairingUri({
        url: "https://host.example.ts.net:4790///",
        hostName: "  ",
        token: "",
      }),
    ).toBe("pitchfork://pair?url=https%3A%2F%2Fhost.example.ts.net%3A4790");

    expect(
      buildPairingUri({
        url: "https://host.example.ts.net:4790/",
        hostName: "my host",
        token: "tok+/=1",
      }),
    ).toBe(
      "pitchfork://pair?url=https%3A%2F%2Fhost.example.ts.net%3A4790&name=my%20host&token=tok%2B%2F%3D1",
    );
  });

  it("detects loopback, Tailscale, LAN, and configured transports", () => {
    expect(isLoopbackUrl("http://127.0.0.1:4790")).toBe(true);
    expect(isLoopbackUrl("http://localhost:4790")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:4790")).toBe(true);
    expect(isLoopbackUrl("http://100.88.12.34:4790")).toBe(false);
    expect(isLoopbackUrl("https://box.example.ts.net:4790")).toBe(false);

    expect(inferPairingTransport("http://127.0.0.1:4790")).toBe("loopback");
    expect(inferPairingTransport("https://box.example.ts.net:4790")).toBe("tailscale");
    expect(inferPairingTransport("http://100.100.42.7:4790")).toBe("tailscale");
    expect(inferPairingTransport("http://192.168.1.50:4790")).toBe("lan");
    expect(inferPairingTransport("https://fkd.example.com")).toBe("configured");
  });

  it("builds fallback pairing info directly from Desktop connection state", () => {
    const loopbackInfo = buildFallbackPairingInfo({
      serverUrl: "http://127.0.0.1:4790/",
      hostName: "local",
    });
    expect(loopbackInfo.transport).toBe("loopback");
    expect(loopbackInfo.requiresToken).toBe(false);
    expect(loopbackInfo.candidates).toHaveLength(1);
    expect(loopbackInfo.candidates[0]?.recommended).toBe(false);

    const tsInfo = buildFallbackPairingInfo({
      serverUrl: "https://server.example.ts.net:4790/",
      hostName: "server",
      token: "secret-tok",
    });
    expect(tsInfo.transport).toBe("tailscale");
    expect(tsInfo.requiresToken).toBe(true);
    expect(tsInfo.url).toBe("https://server.example.ts.net:4790");
    expect(tsInfo.uri).toContain("token=secret-tok");
    expect(tsInfo.candidates[0]?.label).toBe("Tailscale");
    expect(tsInfo.candidates[0]?.recommended).toBe(true);
  });

  it("merges server pairing candidates, preferring Tailscale and keeping Desktop's active non-loopback URL", () => {
    const serverInfo: PairingInfo = {
      uri: "pitchfork://pair?url=http%3A%2F%2F127.0.0.1%3A4790&name=box",
      url: "http://127.0.0.1:4790",
      hostName: "box",
      transport: "loopback",
      requiresToken: true,
      candidates: [
        {
          label: "Local",
          url: "http://127.0.0.1:4790",
          uri: "pitchfork://pair?url=http%3A%2F%2F127.0.0.1%3A4790&name=box",
          transport: "loopback",
        },
        {
          label: "Tailscale IP",
          url: "http://100.77.12.5:4790",
          uri: "pitchfork://pair?url=http%3A%2F%2F100.77.12.5%3A4790&name=box",
          transport: "tailscale",
        },
        {
          label: "Tailscale",
          url: "https://box.example.ts.net:4790",
          uri: "pitchfork://pair?url=https%3A%2F%2Fbox.example.ts.net%3A4790&name=box",
          transport: "tailscale",
          recommended: true,
        },
      ],
    };

    const merged = mergePairingInfo(serverInfo, {
      serverUrl: "https://proxy.example.com:4790",
      hostName: "proxy",
      token: "tok-xyz",
    });

    expect(merged.transport).toBe("tailscale");
    expect(merged.url).toBe("https://box.example.ts.net:4790");
    expect(merged.uri).toContain("token=tok-xyz");
    expect(merged.candidates.some((c) => c.label === "Current")).toBe(true);
  });
});

describe("FkdClient.getPairingInfo", () => {
  it("returns pairing info when /api/v1/pair succeeds and null on 404 or network failure", async () => {
    const okTransport: Transport = {
      async request() {
        return {
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            uri: "pitchfork://pair?url=https%3A%2F%2Fbox.example.ts.net%3A4790",
            url: "https://box.example.ts.net:4790",
            hostName: "box",
            transport: "tailscale",
            requiresToken: false,
            candidates: [],
          }),
        };
      },
    };
    const okClient = new FkdClient({
      baseUrl: "https://box.example.ts.net:4790",
      transport: okTransport,
    });
    expect((await okClient.getPairingInfo())?.hostName).toBe("box");

    const missingTransport: Transport = {
      async request() {
        return {
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: "Unknown API route" }),
        };
      },
    };
    const missingClient = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      transport: missingTransport,
    });
    expect(await missingClient.getPairingInfo()).toBeNull();

    const errTransport: Transport = {
      async request() {
        throw new Error("Network down");
      },
    };
    const errClient = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      transport: errTransport,
    });
    expect(await errClient.getPairingInfo()).toBeNull();
  });
});
