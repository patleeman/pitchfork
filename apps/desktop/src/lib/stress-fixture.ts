// Deterministic, 100% portable lived-in visual QA stress dataset for Pitchfork Desktop.
// Activated via `?demo=1&fixture=stress` (or `createDemoBackend({ fixture: "stress" })`)
// so visual QA and `verve lint` exercise realistic clutter, interleaved replies,
// Monologue rows, attachments, ::visual cards, ::next chips, and Composer pills.

import type {
  ApprovalRecord,
  LedgerEntry,
  LedgerTag,
  ThreadEvent,
  ThreadRecord,
  Topic,
} from "./types";

export type DemoFixtureKind = "default" | "stress";

export interface StressBlobEntry {
  readonly hash: string;
  readonly contentBase64: string;
  readonly mimeType: string;
  readonly label: string;
}

export interface StressDataset {
  readonly latestSeq: number;
  readonly threads: Record<string, ThreadRecord>;
  readonly threadEvents: Record<string, ThreadEvent[]>;
  readonly ledger: LedgerEntry[];
  readonly ledgerTags: Record<number, LedgerTag>;
  readonly approvals: ApprovalRecord[];
  readonly topics: Topic[];
  readonly blobs: readonly StressBlobEntry[];
}

export function isStressFixtureRequested(): boolean {
  try {
    return new URLSearchParams(window.location.search).get("fixture") === "stress";
  } catch {
    return false;
  }
}

// ── Valid deterministic SHA-256 blob hashes (neutral synthetic identifiers) ──

const h = (ch: string) => `sha256:${ch.repeat(64)}`;

export const STRESS_BLOB_HASHES = {
  attachSingle: h("1"),
  attachMulti1: h("2"),
  attachMulti2: h("3"),
  attachMulti3: h("4"),
  attachOnly: h("5"),
  visualBefore: h("a"),
  visualAfter: h("b"),
  visualSingle: h("c"),
  gallery1: h("d"),
  gallery2: h("e"),
  gallery3: h("f"),
} as const;

// ── Zero-dependency pure-TS PNG encoder (CRC32 + zlib store blocks) ──────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i] ?? 0;
    const entry = CRC_TABLE[(c ^ byte) & 0xff] ?? 0;
    c = entry ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  const MOD = 65521;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + (bytes[i] ?? 0)) % MOD;
    b = (b + a) % MOD;
  }
  return ((b << 16) | a) >>> 0;
}

function writeU32BE(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcInput = out.subarray(4, 8 + data.length);
  writeU32BE(out, 8 + data.length, crc32(crcInput));
  return out;
}

function zlibStore(raw: Uint8Array): Uint8Array {
  const MAX_BLOCK = 65535;
  const blockCount = Math.max(1, Math.ceil(raw.length / MAX_BLOCK));
  const out = new Uint8Array(2 + raw.length + blockCount * 5 + 4);
  let pos = 0;
  out[pos++] = 0x78; // CMF: deflate, 32K window
  out[pos++] = 0x01; // FLG: no dict, check bits valid
  for (let off = 0; off < raw.length || off === 0; off += MAX_BLOCK) {
    const end = Math.min(raw.length, off + MAX_BLOCK);
    const len = end - off;
    const isFinal = end >= raw.length ? 1 : 0;
    out[pos++] = isFinal;
    out[pos++] = len & 0xff;
    out[pos++] = (len >>> 8) & 0xff;
    const nlen = ~len & 0xffff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    out.set(raw.subarray(off, end), pos);
    pos += len;
    if (end >= raw.length) break;
  }
  writeU32BE(out, pos, adler32(raw));
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

type Rgb = readonly [number, number, number];

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  const k = Math.max(0, Math.min(1, t));
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
}

function fillRect(
  rgba: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  hPx: number,
  color: Rgb,
): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(width, Math.floor(x + w));
  const y1 = Math.min(height, Math.floor(y + hPx));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const idx = (py * width + px) * 4;
      rgba[idx] = color[0];
      rgba[idx + 1] = color[1];
      rgba[idx + 2] = color[2];
      rgba[idx + 3] = 255;
    }
  }
}

export function encodeSyntheticPngBase64(
  width: number,
  height: number,
  paint: (rgba: Uint8Array, width: number, height: number) => void,
): string {
  const rgba = new Uint8Array(width * height * 4);
  paint(rgba, width, height);

  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter type None
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * stride + 1);
  }

  const signature = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const ihdrChunk = makePngChunk("IHDR", ihdr);
  const idatChunk = makePngChunk("IDAT", zlibStore(raw));
  const iendChunk = makePngChunk("IEND", new Uint8Array(0));

  const total = signature.length + ihdrChunk.length + idatChunk.length + iendChunk.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [signature, ihdrChunk, idatChunk, iendChunk]) {
    out.set(part, pos);
    pos += part.length;
  }
  return toBase64(out);
}

function paintUiMockup(
  rgba: Uint8Array,
  w: number,
  hPx: number,
  opts: { bg: Rgb; rail: Rgb; card: Rgb; accent: Rgb; ink: Rgb; muted: Rgb; noisy?: boolean },
): void {
  fillRect(rgba, w, hPx, 0, 0, w, hPx, opts.bg);
  // Left rail
  fillRect(rgba, w, hPx, 0, 0, Math.round(w * 0.22), hPx, opts.rail);
  fillRect(rgba, w, hPx, 12, 16, Math.round(w * 0.14), 8, opts.accent);
  for (let i = 0; i < 6; i++) {
    fillRect(
      rgba,
      w,
      hPx,
      12,
      38 + i * 18,
      Math.round(w * (0.09 + (i % 3) * 0.025)),
      6,
      opts.muted,
    );
  }
  // Top header bar
  const cx = Math.round(w * 0.22) + 1;
  fillRect(rgba, w, hPx, cx, 0, w - cx, 26, opts.rail);
  fillRect(rgba, w, hPx, cx + 14, 9, 68, 8, opts.ink);
  fillRect(rgba, w, hPx, w - 74, 7, 60, 12, opts.accent);
  // Message lines & cards
  const rows = opts.noisy ? 5 : 3;
  for (let i = 0; i < rows; i++) {
    const ry = 38 + i * (opts.noisy ? 24 : 36);
    if (i % 2 === 1) {
      fillRect(rgba, w, hPx, cx + 16, ry, w - cx - 32, opts.noisy ? 18 : 26, opts.card);
      fillRect(rgba, w, hPx, cx + 26, ry + 6, Math.round((w - cx) * 0.56), 5, opts.ink);
    } else {
      fillRect(rgba, w, hPx, cx + 16, ry, Math.round((w - cx) * 0.72), 5, opts.ink);
      fillRect(rgba, w, hPx, cx + 16, ry + 9, Math.round((w - cx) * 0.52), 5, opts.muted);
    }
  }
  // Bottom composer bar
  fillRect(rgba, w, hPx, cx + 16, hPx - 28, w - cx - 32, 18, opts.card);
  fillRect(rgba, w, hPx, w - 34, hPx - 24, 10, 10, opts.accent);
}

function paintPhotoGradient(
  rgba: Uint8Array,
  w: number,
  hPx: number,
  skyTop: Rgb,
  skyBottom: Rgb,
  horizon: Rgb,
  accent: Rgb,
): void {
  const splitY = Math.round(hPx * 0.62);
  for (let y = 0; y < hPx; y++) {
    const rowColor =
      y < splitY
        ? mixRgb(skyTop, skyBottom, y / Math.max(1, splitY))
        : mixRgb(horizon, [18, 22, 28], (y - splitY) / Math.max(1, hPx - splitY));
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const ridge =
        Math.sin(x * 0.045) * 14 + Math.cos(x * 0.018 + 1.1) * 10 + (y > splitY ? 0 : 0);
      const col = y >= splitY - ridge && y < splitY + 8 ? mixRgb(rowColor, accent, 0.25) : rowColor;
      rgba[idx] = col[0];
      rgba[idx + 1] = col[1];
      rgba[idx + 2] = col[2];
      rgba[idx + 3] = 255;
    }
  }
  // Sun / focal disc
  const cx = Math.round(w * 0.68);
  const cy = Math.round(hPx * 0.34);
  const r = Math.round(Math.min(w, hPx) * 0.12);
  for (let y = cy - r; y <= cy + r; y++) {
    for (let x = cx - r; x <= cx + r; x++) {
      if (x < 0 || y < 0 || x >= w || y >= hPx) continue;
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) {
        const idx = (y * w + x) * 4;
        rgba[idx] = accent[0];
        rgba[idx + 1] = accent[1];
        rgba[idx + 2] = accent[2];
        rgba[idx + 3] = 255;
      }
    }
  }
}

let cachedBlobs: readonly StressBlobEntry[] | null = null;

export function buildStressBlobs(): readonly StressBlobEntry[] {
  if (cachedBlobs) return cachedBlobs;
  cachedBlobs = [
    {
      hash: STRESS_BLOB_HASHES.attachSingle,
      label: "Desktop bug screenshot",
      mimeType: "image/png",
      contentBase64: encodeSyntheticPngBase64(320, 200, (rgba, w, hPx) =>
        paintUiMockup(rgba, w, hPx, {
          bg: [24, 26, 30],
          rail: [31, 34, 40],
          card: [40, 44, 52],
          accent: [125, 168, 240],
          ink: [226, 230, 236],
          muted: [110, 118, 130],
          noisy: true,
        }),
      ),
    },
    {
      hash: STRESS_BLOB_HASHES.attachMulti1,
      label: "Horizon reference photo",
      mimeType: "image/png",
      contentBase64: encodeSyntheticPngBase64(320, 200, (rgba, w, hPx) =>
        paintPhotoGradient(
          rgba,
          w,
          hPx,
          [30, 49, 78],
          [134, 165, 198],
          [39, 54, 68],
          [242, 192, 120],
        ),
      ),
    },
    {
      hash: STRESS_BLOB_HASHES.attachMulti2,
      label: "Light surface study",
      mimeType: "image/png",
      contentBase64: encodeSyntheticPngBase64(320, 200, (rgba, w, hPx) =>
        paintUiMockup(rgba, w, hPx, {
          bg: [248, 249, 251],
          rail: [238, 240, 244],
          card: [255, 255, 255],
          accent: [72, 114, 186],
          ink: [44, 48, 56],
          muted: [154, 162, 174],
        }),
      ),
    },
    {
      hash: STRESS_BLOB_HASHES.attachMulti3,
      label: "Mobile posture crop",
      mimeType: "image/png",
      contentBase64: encodeSyntheticPngBase64(220, 320, (rgba, w, hPx) =>
        paintPhotoGradient(
          rgba,
          w,
          hPx,
          [20, 42, 48],
          [62, 116, 124],
          [24, 34, 38],
          [140, 214, 194],
        ),
      ),
    },
    {
      hash: STRESS_BLOB_HASHES.attachOnly,
      label: "Image-only capture",
      mimeType: "image/png",
      contentBase64: encodeSyntheticPngBase64(320, 200, (rgba, w, hPx) =>
        paintPhotoGradient(
          rgba,
          w,
          hPx,
          [46, 34, 66],
          [148, 102, 134],
          [38, 30, 46],
          [246, 176, 122],
        ),
      ),
    },
    {
      hash: STRESS_BLOB_HASHES.visualBefore,
      label: "Before (noisy)",
      mimeType: "image/png",
      contentBase64: encodeSyntheticPngBase64(360, 220, (rgba, w, hPx) =>
        paintUiMockup(rgba, w, hPx, {
          bg: [28, 30, 34],
          rail: [34, 36, 42],
          card: [54, 44, 44],
          accent: [224, 132, 92],
          ink: [216, 218, 224],
          muted: [112, 114, 122],
          noisy: true,
        }),
      ),
    },
    {
      hash: STRESS_BLOB_HASHES.visualAfter,
      label: "After (quiet)",
      mimeType: "image/png",
      contentBase64: encodeSyntheticPngBase64(360, 220, (rgba, w, hPx) =>
        paintUiMockup(rgba, w, hPx, {
          bg: [24, 26, 30],
          rail: [30, 32, 37],
          card: [36, 40, 46],
          accent: [120, 168, 236],
          ink: [232, 236, 242],
          muted: [124, 132, 144],
          noisy: false,
        }),
      ),
    },
    {
      hash: STRESS_BLOB_HASHES.visualSingle,
      label: "Ledger density check",
      mimeType: "image/png",
      contentBase64: encodeSyntheticPngBase64(360, 220, (rgba, w, hPx) =>
        paintUiMockup(rgba, w, hPx, {
          bg: [246, 247, 249],
          rail: [235, 238, 242],
          card: [255, 255, 255],
          accent: [56, 110, 168],
          ink: [36, 40, 48],
          muted: [138, 146, 158],
        }),
      ),
    },
    {
      hash: STRESS_BLOB_HASHES.gallery1,
      label: "Solid Dark",
      mimeType: "image/png",
      contentBase64: encodeSyntheticPngBase64(300, 190, (rgba, w, hPx) =>
        paintUiMockup(rgba, w, hPx, {
          bg: [22, 24, 28],
          rail: [28, 30, 35],
          card: [34, 38, 44],
          accent: [125, 168, 240],
          ink: [230, 234, 240],
          muted: [112, 120, 132],
        }),
      ),
    },
    {
      hash: STRESS_BLOB_HASHES.gallery2,
      label: "Solid Light",
      mimeType: "image/png",
      contentBase64: encodeSyntheticPngBase64(300, 190, (rgba, w, hPx) =>
        paintUiMockup(rgba, w, hPx, {
          bg: [250, 250, 252],
          rail: [240, 242, 246],
          card: [255, 255, 255],
          accent: [64, 108, 178],
          ink: [36, 40, 46],
          muted: [144, 152, 164],
        }),
      ),
    },
    {
      hash: STRESS_BLOB_HASHES.gallery3,
      label: "Glass Dusk",
      mimeType: "image/png",
      contentBase64: encodeSyntheticPngBase64(300, 190, (rgba, w, hPx) =>
        paintPhotoGradient(
          rgba,
          w,
          hPx,
          [14, 28, 44],
          [44, 92, 118],
          [20, 26, 38],
          [130, 218, 200],
        ),
      ),
    },
  ];
  return cachedBlobs;
}

export function buildStressDataset(
  nowIso: (offsetMinutes?: number) => string,
  wikiCommit: string,
): StressDataset {
  const threads: Record<string, ThreadRecord> = {
    thr_stress_canvas: {
      id: "thr_stress_canvas",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:21004",
      title: "Typography rhythm & measure audit",
      goal: "Verify long-form assistant replies hold 62–72ch measure and clear spacing beside active worker cards across 900px and 1440px widths.",
      role: "supervisor",
      status: "active",
      interactive: true,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      createdAt: nowIso(-75),
      updatedAt: nowIso(-4),
    },
    thr_stress_ready: {
      id: "thr_stress_ready",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:21008",
      title: "Monologue noise suppression pass",
      goal: "Keep periodic internal monologue runs visible in Ledger while removing repetitive status strips from the default Chat feed.",
      role: "worker",
      status: "ready_to_land",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/index.md", "/projects/pitchfork/desktop.md"],
      landSummary:
        "Filtered 6 repetitive monologue strips out of Chat without touching Ledger history or Project quiet counts.",
      createdAt: nowIso(-58),
      updatedAt: nowIso(-3),
    },
    thr_stress_active_w: {
      id: "thr_stress_active_w",
      parentId: "thr_stress_canvas",
      rootAncestorId: "main",
      depth: 2,
      forkRef: "seq:21011",
      title: "attachment-grid-reflow",
      goal: "Fix multi-image thumbnail aspect ratios and image-only bubble margins in narrow Workbench splits.",
      role: "worker",
      status: "active",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      createdAt: nowIso(-36),
      updatedAt: nowIso(-1),
    },
    thr_stress_landed_1: {
      id: "thr_stress_landed_1",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:21001",
      title: "Contrast sweep (solid & glass)",
      goal: "Audit OKLCH foreground/muted tokens against WCAG 4.5:1 across dark solid, light solid, and frosted glass surfaces.",
      role: "worker",
      status: "landed",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/domains/design/visual-craft.md"],
      landSummary: "Raised secondary ink floor to 4.9:1 on frosted glass and 6.2:1 on Mist.",
      createdAt: nowIso(-260),
      updatedAt: nowIso(-220),
      sealedAt: nowIso(-220),
    },
    thr_stress_landed_2: {
      id: "thr_stress_landed_2",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:21002",
      title: "Rail truncation & dot spacing",
      goal: "Ensure long Project names and quiet-update dots align cleanly in the 220px left rail.",
      role: "worker",
      status: "landed",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      landSummary: "Added subtle right fade padding before the quiet-update dot.",
      createdAt: nowIso(-180),
      updatedAt: nowIso(-155),
      sealedAt: nowIso(-155),
    },
    thr_stress_discarded: {
      id: "thr_stress_discarded",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:21006",
      title: "Boxed assistant reply experiment",
      goal: "Prototype tinted card container around assistant replies.",
      role: "worker",
      status: "discarded",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      createdAt: nowIso(-120),
      updatedAt: nowIso(-112),
      sealedAt: nowIso(-112),
    },
    thr_stress_reviewer_1: {
      id: "thr_stress_reviewer_1",
      parentId: "thr_stress_ready",
      rootAncestorId: "thr_stress_ready",
      depth: 2,
      forkRef: "seq:21021",
      title: "Code review pass 1 (changes requested)",
      goal: "Verify monologue hiding and Ledger badging across dark and light themes.",
      role: "reviewer",
      status: "discarded",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      landSummary:
        "Requested fixes for empty day headers and monologue buffer splits during review runs.",
      createdAt: nowIso(-20),
      updatedAt: nowIso(-16),
      sealedAt: nowIso(-16),
    },
    thr_stress_reviewer_2: {
      id: "thr_stress_reviewer_2",
      parentId: "thr_stress_ready",
      rootAncestorId: "thr_stress_ready",
      depth: 2,
      forkRef: "seq:21023",
      title: "Code review pass 2 (approved)",
      goal: "Re-verify monologue hiding and Review badge rendering after requested fixes.",
      role: "reviewer",
      status: "landed",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      landSummary:
        "Confirmed both edge cases fixed with zero blockers across dark and light renders.",
      createdAt: nowIso(-12),
      updatedAt: nowIso(-8),
      sealedAt: nowIso(-8),
    },
    thr_stress_burst_ready_1: {
      id: "thr_stress_burst_ready_1",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:21026",
      title: "Remove activity row box borders",
      goal: "Align Running, Ready, Landed, Discarded, and Wiki rows on one borderless hairline grid.",
      role: "worker",
      status: "ready_to_land",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      landSummary: "Removed 4-sided borders and elevated box tints across all activity rows.",
      createdAt: nowIso(-33),
      updatedAt: nowIso(-26),
    },
    thr_stress_burst_ready_2: {
      id: "thr_stress_burst_ready_2",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:21027",
      title: "Rex ActivityGroup parity pass",
      goal: "Mirror unified consecutive operational collapsing inside pf-core and main_view.rs.",
      role: "worker",
      status: "ready_to_land",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/index.md"],
      landSummary: "Added ActivityGroup collapsing with borderless single-line toggle in Rex.",
      createdAt: nowIso(-31),
      updatedAt: nowIso(-25),
    },
    thr_stress_burst_discarded: {
      id: "thr_stress_burst_discarded",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:21028",
      title: "Field Manual distill experiment",
      goal: "Try aggressive auto-pruning of wiki verification sections.",
      role: "worker",
      status: "discarded",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/root.md"],
      createdAt: nowIso(-29),
      updatedAt: nowIso(-27),
      sealedAt: nowIso(-27),
    },
    thr_stress_burst_mono: {
      id: "thr_stress_burst_mono",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:21025",
      title: "Internal monologue",
      goal: "Periodic check of active threads and wiki hygiene.",
      role: "supervisor",
      origin: "monologue",
      status: "landed",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/monologue/notes.md"],
      createdAt: nowIso(-34),
      updatedAt: nowIso(-32),
      sealedAt: nowIso(-32),
    },
    thr_stress_live_worker: {
      id: "thr_stress_live_worker",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:21036",
      title: "Verify dark and light pixel contrast",
      goal: "Run final contrast checks across Mineral and Mist captures.",
      role: "worker",
      status: "active",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "build-node",
      wikiCommit,
      wikiPaths: ["/domains/design/visual-craft.md"],
      createdAt: nowIso(-1),
      updatedAt: nowIso(-1),
    },
  };

  const threadEvents: Record<string, ThreadEvent[]> = {
    thr_stress_canvas: [
      {
        seq: 1,
        ts: nowIso(-74),
        kind: "message",
        actor: "human",
        text: "Audit spacing between unboxed assistant paragraphs and neighboring worker strips at 900px.",
      },
      {
        seq: 2,
        ts: nowIso(-72),
        kind: "tool_call",
        callId: "call_st_1",
        tool: "read_file",
        input: { path: "apps/desktop/src/components/Transcript.tsx" },
      },
      {
        seq: 3,
        ts: nowIso(-72),
        kind: "tool_result",
        callId: "call_st_1",
        tool: "read_file",
        ok: true,
        summary: "Inspected message spacing rules",
      },
      {
        seq: 4,
        ts: nowIso(-68),
        kind: "message",
        actor: "assistant",
        text: "Unboxed replies sit cleanly at `68ch` max width, while worker cards stay distinct via bordered surface elevation and status iconography.",
      },
    ],
  };

  const ledger: LedgerEntry[] = [
    {
      seq: 21000,
      id: "ent_s_21000",
      actor: "human",
      createdAt: nowIso(-290),
      refs: [],
      kind: "message",
      role: "human",
      text: "Let's stress-test our real daily Chat & Ledger rhythm—long answers, interleaved replies, photo attachments, and noisy background monologue strips.",
    },
    {
      seq: 21001,
      id: "ent_s_21001",
      actor: "main",
      createdAt: nowIso(-260),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_stress_landed_1",
      title: "Contrast sweep (solid & glass)",
      goal: "Audit OKLCH foreground/muted tokens against WCAG 4.5:1 across dark solid, light solid, and frosted glass surfaces.",
      role: "worker",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 21002,
      id: "ent_s_21002",
      actor: "main",
      createdAt: nowIso(-220),
      refs: [],
      kind: "thread_land",
      threadId: "thr_stress_landed_1",
      summary: "Raised secondary ink floor to 4.9:1 on frosted glass and 6.2:1 on Mist.",
      landedBy: "main",
    },
    // Monologue flood #1–#3
    {
      seq: 21003,
      id: "ent_s_21003_mono1",
      actor: "system",
      createdAt: nowIso(-205),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "quiet",
      quiet: true,
      topicId: "top_stress_design",
      text: "Internal monologue — [chief-of-staff] Checked 4 active threads and daemon health; zero stuck approvals and disk usage sits at 41%.",
    },
    {
      seq: 21004,
      id: "ent_s_21004",
      actor: "main",
      createdAt: nowIso(-195),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_stress_canvas",
      title: "Typography rhythm & measure audit",
      goal: "Verify long-form assistant replies hold 62–72ch measure and clear spacing beside active worker cards across 900px and 1440px widths.",
      role: "supervisor",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 21005,
      id: "ent_s_21005_mono2",
      actor: "system",
      createdAt: nowIso(-170),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "quiet",
      quiet: true,
      topicId: "top_stress_docs",
      text: "Internal monologue — [wiki-distill] Consolidated duplicate design checklist bullets into visual-craft rules and removed two expired cooldown notes.",
    },
    {
      seq: 21006,
      id: "ent_s_21006",
      actor: "main",
      createdAt: nowIso(-160),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_stress_discarded",
      title: "Boxed assistant reply experiment",
      goal: "Prototype tinted card container around assistant replies.",
      role: "worker",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 21007,
      id: "ent_s_21007",
      actor: "main",
      createdAt: nowIso(-150),
      refs: [],
      kind: "thread_discard",
      threadId: "thr_stress_discarded",
      reason: "Boxed assistant replies looked identical to running worker strips.",
      discardedBy: "main",
    },
    {
      seq: 21008,
      id: "ent_s_21008",
      actor: "main",
      createdAt: nowIso(-140),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_stress_ready",
      title: "Monologue noise suppression pass",
      goal: "Keep periodic internal monologue runs visible in Ledger while removing repetitive status strips from the default Chat feed.",
      role: "worker",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    // Long multi-paragraph assistant reply + code/diff fence interleaved with workers
    {
      seq: 21009,
      id: "ent_s_21009",
      actor: "main",
      createdAt: nowIso(-128),
      refs: [{ target: "ent_s_21000", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: "antigravity",
      model: "studio-preview",
      text: [
        "Three structural defects keep showing up whenever our UI changes are only verified against tiny 3-message demos. First, calm whitespace evaporates once six periodic Internal Monologue entries land between two user prompts—turning the primary conversation into an activity feed.",
        "",
        "Second, long multi-paragraph replies need unmistakable visual separation from bordered worker cards. Keeping assistant prose completely unboxed while reserving card borders, progress indicators, and action rows for actual threads ensures you can scan a busy afternoon in one glance.",
        "",
        "| Surface | Target state | Common failure under real load |",
        "| --- | --- | --- |",
        "| Main Chat | Unboxed prose + quiet thread strips | Boxed concurrent replies blend with workers |",
        "| Ledger | Complete chronological work tree | Missing monologue context or terse IDs |",
        "| Left Rail | Sparse curated projects | Truncation collides with quiet dots |",
        "",
        "```ts",
        "export interface VisualQaBudget {",
        "  readonly maxOverflowPx: number;",
        "  readonly minContrastRatio: number;",
        "  readonly requiredThemes: readonly string[];",
        "}",
        "```",
        "",
        "```diff",
        "- const renderMonologueInChat = true;",
        "+ const renderMonologueInChat = false;",
        "+ const renderMonologueInLedger = true;",
        "```",
      ].join("\n"),
    },
    // Monologue flood #4
    {
      seq: 21010,
      id: "ent_s_21010_mono3",
      actor: "system",
      createdAt: nowIso(-104),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "quiet",
      quiet: true,
      topicId: "top_stress_perf",
      text: "Internal monologue — [repo-scouting] Scanned 3 active repositories; zero failing CI runs and 1 stale draft branch ready to archive.",
    },
    // Single image attachment user prompt
    {
      seq: 21011,
      id: "ent_s_21011",
      actor: "human",
      createdAt: nowIso(-88),
      refs: [],
      kind: "message",
      role: "human",
      attachmentBlobs: [STRESS_BLOB_HASHES.attachSingle],
      text: "Here is the crowded screenshot from yesterday—notice how the noisy status rows push the actual answer off the fold.",
    },
    {
      seq: 21012,
      id: "ent_s_21012",
      actor: "main",
      createdAt: nowIso(-78),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_stress_active_w",
      title: "attachment-grid-reflow",
      goal: "Fix multi-image thumbnail aspect ratios and image-only bubble margins in narrow Workbench splits.",
      role: "worker",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    // Monologue flood #5
    {
      seq: 21013,
      id: "ent_s_21013_mono4",
      actor: "system",
      createdAt: nowIso(-64),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "quiet",
      quiet: true,
      topicId: "top_stress_design",
      text: "Internal monologue — [design-walk] Captured dark and light snapshots at 1440px; flagged subtitle clutter in Library header for next polish pass.",
    },
    // Multi-image user attachment
    {
      seq: 21014,
      id: "ent_s_21014",
      actor: "human",
      createdAt: nowIso(-52),
      refs: [],
      kind: "message",
      role: "human",
      attachmentBlobs: [
        STRESS_BLOB_HASHES.attachMulti1,
        STRESS_BLOB_HASHES.attachMulti2,
        STRESS_BLOB_HASHES.attachMulti3,
      ],
      text: "Compare these three crops side by side—horizon tone, light surface contrast, and narrow portrait framing.",
    },
    // Image-only user message
    {
      seq: 21015,
      id: "ent_s_21015",
      actor: "human",
      createdAt: nowIso(-44),
      refs: [],
      kind: "message",
      role: "human",
      attachmentBlobs: [STRESS_BLOB_HASHES.attachOnly],
      text: "",
    },
    // Interleaved concurrent reply referencing earlier prompt #21011
    {
      seq: 21016,
      id: "ent_s_21016",
      actor: "main",
      createdAt: nowIso(-36),
      refs: [{ target: "ent_s_21011", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: "antigravity",
      model: "studio-preview",
      quotedText: "notice how the noisy status rows push the actual answer off the fold",
      text: [
        "Confirmed on the screenshot you attached earlier—five consecutive background check strips ate 340px of vertical height above the real reply. Moving routine checks strictly into Ledger restores immediate readability without dropping auditability.",
        "",
        `::visual{before="${STRESS_BLOB_HASHES.visualBefore}" after="${STRESS_BLOB_HASHES.visualAfter}" beforeLabel="Before" afterLabel="After" title="Chat clutter reduction pass" caption="Comparing noisy feed density against quiet unboxed prose"}`,
      ].join("\n"),
    },
    // Monologue flood #6
    {
      seq: 21017,
      id: "ent_s_21017_mono5",
      actor: "system",
      createdAt: nowIso(-22),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "quiet",
      quiet: true,
      topicId: "top_stress_mobile",
      text: "Internal monologue — [post-ship-loop] Verified mobile simulator baseline and checked pending visual QA items across folded and unfolded postures.",
    },
    {
      seq: 21018,
      id: "ent_s_21018",
      actor: "main",
      createdAt: nowIso(-14),
      refs: [],
      kind: "wiki_commit",
      gitCommit: wikiCommit,
      paths: ["/projects/pitchfork/desktop.md", "/domains/design/visual-craft.md"],
      proposalId: "prop_stress_design",
    },
    {
      seq: 21019,
      id: "ent_s_21019",
      actor: "main",
      createdAt: nowIso(-9),
      refs: [],
      kind: "approval",
      approvalId: "apr_stress_walk",
      threadId: "thr_stress_ready",
      source: "ask_human",
      status: "requested",
      summary: "Promote the quiet Chat default after reviewing the before/after visual proof?",
    },
    // Final assistant reply with gallery + single visual + ::next chips
    {
      seq: 21020,
      id: "ent_s_21020",
      actor: "main",
      createdAt: nowIso(-3),
      refs: [{ target: "ent_s_21014", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: "antigravity",
      model: "studio-preview",
      text: [
        "All three theme families hold steady in the lived-in fixture. Multi-image attachment grids wrap cleanly down to 900px, image-only bubbles keep tight symmetric margins, and before/after comparisons open side by side in the gallery and lightbox.",
        "",
        `::visual{blobs="${STRESS_BLOB_HASHES.gallery1}|${STRESS_BLOB_HASHES.gallery2}|${STRESS_BLOB_HASHES.gallery3}" labels="Solid Dark|Solid Light|Glass Dusk" title="Theme sweep gallery"}`,
        "",
        `::visual{blob="${STRESS_BLOB_HASHES.visualSingle}" label="Ledger view" title="Monologue entries preserved in Ledger"}`,
        "",
        "What would you like to review next?",
        "",
        '::next{reply="Inspect Ledger|Compare glass theme|Approve quiet Chat"}',
      ].join("\n"),
    },
    // Settled mixed operational burst (mirrors 10+ stacked rows: Monologue + 2 Ready + Discarded + 6 Wiki commits)
    // Must collapse into ONE borderless single-line Activity Drawer by default!
    {
      seq: 21025,
      id: "ent_s_21025",
      actor: "main",
      createdAt: nowIso(-34),
      refs: [],
      kind: "thread_fork",
      origin: "monologue",
      threadId: "thr_stress_burst_mono",
      title: "Internal monologue",
      goal: "Periodic check of active threads and wiki hygiene.",
      role: "supervisor",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 21026,
      id: "ent_s_21026",
      actor: "main",
      createdAt: nowIso(-33),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_stress_burst_ready_1",
      title: "Remove activity row box borders",
      goal: "Align Running, Ready, Landed, Discarded, and Wiki rows on one borderless hairline grid.",
      role: "worker",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 21027,
      id: "ent_s_21027",
      actor: "main",
      createdAt: nowIso(-31),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_stress_burst_ready_2",
      title: "Rex ActivityGroup parity pass",
      goal: "Mirror unified consecutive operational collapsing inside pf-core and main_view.rs.",
      role: "worker",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 21028,
      id: "ent_s_21028",
      actor: "main",
      createdAt: nowIso(-29),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_stress_burst_discarded",
      title: "Field Manual distill experiment",
      goal: "Try aggressive auto-pruning of wiki verification sections.",
      role: "worker",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 21029,
      id: "ent_s_21029",
      actor: "main",
      createdAt: nowIso(-27),
      refs: [],
      kind: "thread_discard",
      threadId: "thr_stress_burst_discarded",
      reason: "Verification sections stayed essential for release safety.",
      discardedBy: "main",
    },
    {
      seq: 21030,
      id: "ent_s_21030",
      actor: "main",
      createdAt: nowIso(-26),
      refs: [],
      kind: "wiki_commit",
      gitCommit: wikiCommit,
      paths: ["/projects/pitchfork/desktop.md"],
    },
    {
      seq: 21031,
      id: "ent_s_21031",
      actor: "main",
      createdAt: nowIso(-25),
      refs: [],
      kind: "wiki_commit",
      gitCommit: wikiCommit,
      paths: ["/projects/pitchfork/index.md"],
    },
    {
      seq: 21032,
      id: "ent_s_21032",
      actor: "main",
      createdAt: nowIso(-24),
      refs: [],
      kind: "wiki_commit",
      gitCommit: wikiCommit,
      paths: ["/domains/design/visual-craft.md"],
    },
    {
      seq: 21033,
      id: "ent_s_21033",
      actor: "main",
      createdAt: nowIso(-24),
      refs: [],
      kind: "wiki_commit",
      gitCommit: wikiCommit,
      paths: ["/domains/design/anti-slop.md"],
    },
    {
      seq: 21034,
      id: "ent_s_21034",
      actor: "main",
      createdAt: nowIso(-23),
      refs: [],
      kind: "wiki_commit",
      gitCommit: wikiCommit,
      paths: ["/domains/design/harness-taste.md"],
    },
    {
      seq: 21035,
      id: "ent_s_21035",
      actor: "main",
      createdAt: nowIso(-23),
      refs: [],
      kind: "wiki_commit",
      gitCommit: wikiCommit,
      paths: ["/root.md"],
    },
    {
      seq: 21036,
      id: "ent_s_21036_msg",
      actor: "human",
      createdAt: nowIso(-20),
      refs: [],
      kind: "message",
      role: "human",
      text: "Much calmer—keeping those 10 background updates tucked behind one hairline drawer lets the actual thread stay readable.",
    },
    {
      seq: 21037,
      id: "ent_s_21037_msg",
      actor: "main",
      createdAt: nowIso(-18),
      refs: [{ target: "ent_s_21036_msg", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: "antigravity",
      model: "studio-preview",
      text: "Agreed. Click the drawer anytime to inspect every worker, wiki commit, or monologue run inline—and newly streaming work peeks borderlessly until it finishes and settles.",
    },
    // Trailing live-streaming operational burst (proves live-preview mode right above the composer!)
    {
      seq: 21038,
      id: "ent_s_21038",
      actor: "main",
      createdAt: nowIso(-2),
      refs: [],
      kind: "wiki_commit",
      gitCommit: wikiCommit,
      paths: ["/projects/pitchfork/desktop.md"],
    },
    {
      seq: 21039,
      id: "ent_s_21039",
      actor: "main",
      createdAt: nowIso(-1),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_stress_live_worker",
      title: "Verify dark and light pixel contrast",
      goal: "Run final contrast checks across Mineral and Mist captures.",
      role: "worker",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    // Internal reviewer loop (must stay hidden from Main Chat and visible as Review in Ledger)
    {
      seq: 21021,
      id: "ent_s_21021",
      actor: "main",
      createdAt: nowIso(-2),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_stress_reviewer_1",
      title: "Code review pass 1 (changes requested)",
      goal: "Verify monologue hiding and Ledger badging across dark and light themes.",
      role: "reviewer",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 21022,
      id: "ent_s_21022",
      actor: "main",
      createdAt: nowIso(-2),
      refs: [],
      kind: "thread_discard",
      threadId: "thr_stress_reviewer_1",
      reason:
        "Requested fixes for empty day headers and monologue buffer splits during review runs.",
      discardedBy: "main",
    },
    {
      seq: 21023,
      id: "ent_s_21023",
      actor: "main",
      createdAt: nowIso(-1),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_stress_reviewer_2",
      title: "Code review pass 2 (approved)",
      goal: "Re-verify monologue hiding and Review badge rendering after requested fixes.",
      role: "reviewer",
      provider: "antigravity",
      model: "studio-preview",
      host: "build-node",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 21024,
      id: "ent_s_21024",
      actor: "main",
      createdAt: nowIso(-1),
      refs: [],
      kind: "thread_land",
      threadId: "thr_stress_reviewer_2",
      summary: "Confirmed both edge cases fixed with zero blockers across dark and light renders.",
      landedBy: "main",
    },
  ];

  const ledgerTags: Record<number, LedgerTag> = {
    21000: {
      ledgerSeq: 21000,
      topicId: "top_stress_design",
      routing: "stay_main",
      confidence: 0.97,
      reason: "Visual QA stress dataset",
      source: "decision",
      updatedAt: nowIso(-289),
    },
    21003: {
      ledgerSeq: 21003,
      topicId: "top_stress_design",
      routing: "stay_main",
      confidence: 0.95,
      reason: "monologue:chief-of-staff",
      source: "decision",
      updatedAt: nowIso(-204),
    },
    21005: {
      ledgerSeq: 21005,
      topicId: "top_stress_docs",
      routing: "stay_main",
      confidence: 0.94,
      reason: "monologue:wiki-distill",
      source: "decision",
      updatedAt: nowIso(-169),
    },
    21010: {
      ledgerSeq: 21010,
      topicId: "top_stress_perf",
      routing: "stay_main",
      confidence: 0.93,
      reason: "monologue:repo-scouting",
      source: "decision",
      updatedAt: nowIso(-103),
    },
    21011: {
      ledgerSeq: 21011,
      topicId: "top_stress_design",
      routing: "stay_main",
      confidence: 0.96,
      reason: "User screenshot feedback",
      source: "decision",
      updatedAt: nowIso(-87),
    },
    21013: {
      ledgerSeq: 21013,
      topicId: "top_stress_design",
      routing: "stay_main",
      confidence: 0.94,
      reason: "monologue:design-walk",
      source: "decision",
      updatedAt: nowIso(-63),
    },
    21014: {
      ledgerSeq: 21014,
      topicId: "top_stress_mobile",
      routing: "stay_main",
      confidence: 0.92,
      reason: "Multi-image visual check",
      source: "decision",
      updatedAt: nowIso(-51),
    },
    21017: {
      ledgerSeq: 21017,
      topicId: "top_stress_mobile",
      routing: "stay_main",
      confidence: 0.95,
      reason: "monologue:post-ship-loop",
      source: "decision",
      updatedAt: nowIso(-21),
    },
  };

  const approvals: ApprovalRecord[] = [
    {
      id: "apr_stress_walk",
      threadId: "thr_stress_ready",
      source: "ask_human",
      status: "pending",
      request: {
        question: "Promote the quiet Chat default after reviewing the before/after visual proof?",
        detail:
          "Internal Monologue runs stay fully visible inside Ledger and Project quiet updates.",
        options: ["Approve quiet Chat", "Keep showing in Chat", "Review Ledger first"],
      },
      createdAt: nowIso(-9),
    },
  ];

  const topics: Topic[] = [
    {
      id: "top_stress_design",
      title: "Design Discipline & Visual QA Loop",
      status: "active",
      priority: 4,
      ownershipMode: "pairing",
      delegationState: "moving",
      summary:
        "Lived-in stress fixtures, automated visual linting, and independent rendered pixel reviews before landing any UI work.",
      nextAction: "Review before/after & gallery",
      ledgerSeq: 21000,
      threadIds: ["thr_stress_canvas", "thr_stress_ready", "thr_stress_landed_1"],
      pageIds: ["pg_desktop_spec"],
      designIds: ["dsn_workbench_v2"],
      unreadQuietCount: 2,
      updatedAt: nowIso(-3),
    },
    {
      id: "top_stress_mobile",
      title: "Mobile Companion Ergonomics",
      status: "active",
      priority: 3,
      ownershipMode: "delegated",
      delegationState: "moving",
      summary: "Folded and unfolded simulator verification across dark and light appearances.",
      nextAction: "Verify multi-image wrap",
      ledgerSeq: 21014,
      threadIds: ["thr_stress_active_w"],
      pageIds: ["pg_review_notes"],
      unreadQuietCount: 1,
      updatedAt: nowIso(-12),
    },
    {
      id: "top_stress_perf",
      title: "Long-Session Scroll & Virtualization Benchmarks",
      status: "active",
      priority: 2,
      ownershipMode: "delegated",
      delegationState: "healthy",
      standingBar: "Keep 5,000-row ledger derivation under 16ms.",
      checkIntervalMinutes: 720,
      summary: "Synthetic scale profiling across narrow and wide split panes.",
      nextAction: "Healthy, next check in 12h",
      ledgerSeq: 21010,
      threadIds: ["thr_stress_landed_2"],
      pageIds: [],
      unreadQuietCount: 1,
      updatedAt: nowIso(-28),
    },
    {
      id: "top_stress_docs",
      title: "Field Manual & Wiki Hygiene",
      status: "active",
      priority: 1,
      ownershipMode: "delegated",
      delegationState: "waiting_on_you",
      summary: "Auto-condensing repeated taste guidelines and pruning stale placeholders.",
      nextAction: "Waiting on decision",
      ledgerSeq: 21005,
      threadIds: [],
      pageIds: [],
      updatedAt: nowIso(-64),
    },
    {
      id: "top_stress_queue",
      title: "Smart Queue",
      status: "active",
      priority: 1,
      ownershipMode: "pairing",
      delegationState: "healthy",
      summary: "Batching quick follow-ups without interrupting running turns.",
      nextAction: "Monitoring",
      ledgerSeq: null,
      threadIds: [],
      pageIds: [],
      updatedAt: nowIso(-180),
    },
    {
      id: "top_stress_tokens",
      title: "Color Token Contrast Sweep",
      status: "active",
      priority: 0,
      ownershipMode: "delegated",
      delegationState: "stalled",
      summary: "Checking subtle muted labels across frosted glass backdrops.",
      nextAction: "Needs retry",
      ledgerSeq: null,
      threadIds: [],
      pageIds: [],
      updatedAt: nowIso(-390),
    },
    {
      id: "top_stress_cli",
      title: "Daemon Sync",
      status: "active",
      priority: 0,
      ownershipMode: "delegated",
      delegationState: "healthy",
      summary: "Periodic snapshot and health probes.",
      nextAction: "Healthy",
      ledgerSeq: null,
      threadIds: [],
      pageIds: [],
      updatedAt: nowIso(-520),
    },
    {
      id: "top_stress_old_1",
      title: "Legacy Tab Bar Prototype",
      status: "parked",
      priority: -1,
      ownershipMode: "pairing",
      summary: "Replaced by unified 40px titlebar.",
      nextAction: "Parked",
      ledgerSeq: null,
      threadIds: [],
      pageIds: [],
      updatedAt: nowIso(-2160),
    },
    {
      id: "top_stress_old_2",
      title: "Initial Theme Tokens v1",
      status: "done",
      priority: 0,
      ownershipMode: "pairing",
      summary: "Shipped OKLCH four-stop surface ladder.",
      nextAction: "Completed",
      ledgerSeq: null,
      threadIds: [],
      pageIds: [],
      updatedAt: nowIso(-4320),
    },
    {
      id: "top_stress_old_3",
      title: "Boxed Reply Exploration",
      status: "dropped",
      priority: 0,
      ownershipMode: "pairing",
      summary: "Dropped to keep prose clearly separated from worker cards.",
      nextAction: "Archived",
      ledgerSeq: null,
      threadIds: [],
      pageIds: [],
      updatedAt: nowIso(-7200),
    },
  ];

  return {
    latestSeq: 21039,
    threads,
    threadEvents,
    ledger,
    ledgerTags,
    approvals,
    topics,
    blobs: buildStressBlobs(),
  };
}

export const STRESS_COMPOSER_QUOTE_PILLS = [
  {
    kind: "quote" as const,
    label: "#21009",
    entryId: "ent_s_21009",
    seq: 21009,
    snippet:
      "Keeping assistant prose completely unboxed while reserving card borders for actual threads",
  },
  {
    kind: "quote" as const,
    label: "Pin #1 · After",
    entryId: "ent_s_21016",
    seq: 21016,
    snippet:
      "Increase spacing above the before/after comparison caption by 4px on narrow viewports",
  },
] as const;
