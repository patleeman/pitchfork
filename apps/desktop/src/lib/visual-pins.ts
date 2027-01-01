// Pure pixel-pin state, coordinate helpers, and composer-pill serialization
// for inline `::visual{...}` proof cards. Zero React/DOM imports for direct Node Vitest tests.

import type { AddPillEventDetail } from "./composer-pills";

export interface VisualPin {
  readonly id: string;
  readonly index: number;
  readonly blobHash: string;
  /** Horizontal offset as a percentage in `[0, 100]`, rounded to 1 decimal place. */
  readonly xPct: number;
  /** Vertical offset as a percentage in `[0, 100]`, rounded to 1 decimal place. */
  readonly yPct: number;
  readonly note: string;
  /** Optional item label for galleries (e.g. "Dark", "Light") or compare side ("Before", "After"). */
  readonly viewLabel?: string;
  /** Optional frame timestamp in seconds (`>= 0`, rounded to 1 decimal place) for motion clips. */
  readonly timestampSec?: number;
}

export function createVisualPinId(): string {
  return `vp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

export function clampTimestampSec(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 10) / 10;
}

/** Formats a video frame timestamp concisely for pin pills (e.g. `t=1.4s`). */
export function formatPinTimestamp(seconds: number): string {
  const t = clampTimestampSec(seconds);
  return `t=${t.toFixed(1)}s`;
}

/** Formats elapsed or total media duration as tabular `m:ss` (or `m:ss.d` when requested). */
export function formatMediaClock(seconds: number, showTenths = false): string {
  if (!Number.isFinite(seconds) || seconds < 0) return showTenths ? "0:00.0" : "0:00";
  const rounded = showTenths ? Math.round(seconds * 10) / 10 : Math.floor(seconds);
  const mins = Math.floor(rounded / 60);
  const secs = Math.floor(rounded % 60);
  const secStr = String(secs).padStart(2, "0");
  if (!showTenths) return `${mins}:${secStr}`;
  const tenths = Math.floor((rounded - Math.floor(rounded)) * 10 + 1e-6);
  return `${mins}:${secStr}.${tenths}`;
}

/** Converts normalized `(xPct, yPct)` percentages into a human-readable image region. */
export function describeVisualRegion(xPct: number, yPct: number): string {
  const x = clampPct(xPct);
  const y = clampPct(yPct);
  const v = y < 33.4 ? "top" : y > 66.6 ? "bottom" : "middle";
  const h = x < 33.4 ? "left" : x > 66.6 ? "right" : "center";
  if (v === "middle" && h === "center") return "center";
  return `${v}-${h}`;
}

/** Adds a new numbered pixel pin at `(xPct, yPct)` and renumbers sequentially. */
export function addVisualPin(
  pins: readonly VisualPin[],
  input: Omit<VisualPin, "id" | "index"> & { id?: string },
): { readonly pins: VisualPin[]; readonly created: VisualPin } {
  const created: VisualPin = {
    id: input.id?.trim() || createVisualPinId(),
    index: pins.length + 1,
    blobHash: input.blobHash,
    xPct: clampPct(input.xPct),
    yPct: clampPct(input.yPct),
    note: input.note,
    ...(input.viewLabel ? { viewLabel: input.viewLabel } : {}),
    ...(input.timestampSec !== undefined
      ? { timestampSec: clampTimestampSec(input.timestampSec) }
      : {}),
  };
  return { pins: [...pins, created], created };
}

/** Updates a pin's note text while leaving coordinates and order intact. */
export function updateVisualPinNote(
  pins: readonly VisualPin[],
  pinId: string,
  note: string,
): VisualPin[] {
  return pins.map((p) => (p.id === pinId ? { ...p, note } : p));
}

/** Removes a pin and keeps remaining pins numbered sequentially `1..N`. */
export function removeVisualPin(pins: readonly VisualPin[], pinId: string): VisualPin[] {
  return pins.filter((p) => p.id !== pinId).map((p, idx) => ({ ...p, index: idx + 1 }));
}

/** Formats a single pixel pin into concise, self-contained feedback text for Main. */
export function formatVisualPinLine(pin: VisualPin, visualTitle?: string): string {
  const viewPart = pin.viewLabel?.trim() ? ` · ${pin.viewLabel.trim()}` : "";
  const timePart =
    pin.timestampSec !== undefined ? ` · ${formatPinTimestamp(pin.timestampSec)}` : "";
  const x = Math.round(clampPct(pin.xPct));
  const y = Math.round(clampPct(pin.yPct));
  const region = describeVisualRegion(pin.xPct, pin.yPct);
  const note = pin.note.replace(/\s+/g, " ").trim() || "Review this spot";
  const titlePart = visualTitle?.trim() ? `, ${visualTitle.trim()}` : "";
  return `Pin #${pin.index}${viewPart}${timePart}: ${note} (${x}%, ${y}% ${region}${titlePart})`;
}

/**
 * Builds ordered `ADD_COMPOSER_PILL_EVENT` payloads (one crisp quote pill per pin)
 * so the user can edit, delete, or reorder individual pins directly inside the composer.
 */
export function buildVisualFeedbackPills(
  pins: readonly VisualPin[],
  options?: {
    readonly visualTitle?: string;
    readonly entryId?: string;
    readonly seq?: number;
  },
): AddPillEventDetail[] {
  const fallbackEntryId = pins[0] ? `visual:${pins[0].blobHash.slice(7, 15)}` : "visual:proof";
  const entryId = options?.entryId?.trim() || fallbackEntryId;
  return pins.map((pin) => ({
    pill: {
      kind: "quote",
      entryId,
      ...(options?.seq !== undefined ? { seq: options.seq } : {}),
      snippet: formatVisualPinLine(pin, options?.visualTitle),
    },
  }));
}

export interface MediaBoxRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/**
 * Computes the actual aspect-fitted content rect of a rendered `<video>` element so
 * frame-level pins ignore letterbox/pillarbox bars and align accurately with video pixels.
 */
export function computeFittedMediaRect(
  elementRect: MediaBoxRect,
  mediaWidth: number,
  mediaHeight: number,
): MediaBoxRect {
  if (
    elementRect.width <= 0 ||
    elementRect.height <= 0 ||
    !Number.isFinite(mediaWidth) ||
    !Number.isFinite(mediaHeight) ||
    mediaWidth <= 0 ||
    mediaHeight <= 0
  ) {
    return elementRect;
  }
  const elemAspect = elementRect.width / elementRect.height;
  const mediaAspect = mediaWidth / mediaHeight;
  if (mediaAspect > elemAspect) {
    const height = elementRect.width / mediaAspect;
    const offsetY = (elementRect.height - height) / 2;
    return {
      left: elementRect.left,
      top: elementRect.top + offsetY,
      width: elementRect.width,
      height,
    };
  }
  const width = elementRect.height * mediaAspect;
  const offsetX = (elementRect.width - width) / 2;
  return {
    left: elementRect.left + offsetX,
    top: elementRect.top,
    width,
    height: elementRect.height,
  };
}

/** Computes anchored popover placement so note popovers stay inside the image stage. */
export function computePinPopoverPlacement(
  xPct: number,
  yPct: number,
): { readonly alignX: "start" | "end"; readonly alignY: "below" | "above" } {
  return {
    alignX: clampPct(xPct) > 64 ? "end" : "start",
    alignY: clampPct(yPct) > 66 ? "above" : "below",
  };
}
