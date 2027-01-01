// Core data structures, geometry, stroke simplification, undo/redo history,
// serialization, and local fallback persistence for the Pitchfork Whiteboard.

import type { DesignDetail, DesignSummary } from "./types";

export type ShapeKind = "rect" | "round" | "ellipse" | "diamond" | "sticky";

export type WhiteboardElement =
  | {
      id: string;
      kind: "image";
      x: number;
      y: number;
      w: number;
      h: number;
      blobHash?: string;
      src?: string;
      caption?: string;
      z?: number;
    }
  | {
      id: string;
      kind: "draw";
      points: [number, number][];
      color: string;
      width: number;
      z?: number;
    }
  | {
      id: string;
      kind: "text";
      x: number;
      y: number;
      w: number;
      h?: number;
      text: string;
      color?: string;
      bg?: string;
      fontSize?: number;
      z?: number;
    }
  | {
      id: string;
      kind: "shape";
      shape: ShapeKind;
      x: number;
      y: number;
      w: number;
      h: number;
      label?: string;
      color?: string;
      fill?: string;
      z?: number;
    }
  | {
      id: string;
      kind: "arrow";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      fromId?: string;
      toId?: string;
      label?: string;
      color?: string;
      z?: number;
    };

export interface DesignBoard {
  version: 1;
  updatedAt: string;
  updatedBy?: string;
  elements: WhiteboardElement[];
}

export interface ExtendedDesignSummary extends DesignSummary {
  screenCount?: number;
  elementCount?: number;
  board?: DesignBoard;
}

export interface ExtendedDesignDetail extends DesignDetail {
  board?: DesignBoard;
  screenCount?: number;
  elementCount?: number;
}

export type WhiteboardTool =
  | "select"
  | "pan"
  | "draw"
  | "text"
  | "sticky"
  | "rect"
  | "round"
  | "ellipse"
  | "diamond"
  | "arrow"
  | "comment";

export type ResizeHandle = "nw" | "ne" | "sw" | "se";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ColorSwatch {
  id: string;
  label: string;
  /** CSS value used for stroke/text rendering (adapts to light/dark themes when var-backed). */
  css: string;
  /** Soft translucent fill for shapes using this swatch. */
  fill: string;
}

export const COLOR_SWATCHES: readonly ColorSwatch[] = [
  {
    id: "ink",
    label: "Ink",
    css: "var(--foreground)",
    fill: "color-mix(in oklab, var(--foreground) 5%, var(--card))",
  },
  {
    id: "blue",
    label: "Blue",
    css: "#3b82f6",
    fill: "color-mix(in oklab, #3b82f6 12%, var(--card))",
  },
  {
    id: "emerald",
    label: "Emerald",
    css: "#10b981",
    fill: "color-mix(in oklab, #10b981 12%, var(--card))",
  },
  {
    id: "amber",
    label: "Amber",
    css: "#f59e0b",
    fill: "color-mix(in oklab, #f59e0b 14%, var(--card))",
  },
  {
    id: "red",
    label: "Red",
    css: "#ef4444",
    fill: "color-mix(in oklab, #ef4444 12%, var(--card))",
  },
  {
    id: "purple",
    label: "Purple",
    css: "#8b5cf6",
    fill: "color-mix(in oklab, #8b5cf6 12%, var(--card))",
  },
];

export const STROKE_WIDTHS = [2, 4, 8] as const;
export type StrokeWidth = (typeof STROKE_WIDTHS)[number];

export const TEXT_SIZES = [
  { id: "sm", label: "S", size: 13 },
  { id: "md", label: "M", size: 16 },
  { id: "lg", label: "L", size: 22 },
] as const;

const SWATCH_BY_ID = new Map(COLOR_SWATCHES.map((s) => [s.id, s]));

export function resolveStrokeColor(color?: string): string {
  if (!color || color === "ink") return "var(--foreground)";
  return SWATCH_BY_ID.get(color)?.css ?? color;
}

export function resolveShapeFill(color?: string, fill?: string): string {
  if (fill) return SWATCH_BY_ID.get(fill)?.fill ?? fill;
  if (!color || color === "ink") return "var(--surface-raised-solid)";
  const swatch = SWATCH_BY_ID.get(color);
  if (swatch) return swatch.fill;
  return `color-mix(in oklab, ${color} 11%, var(--card))`;
}

let idCounter = 0;

export function createElementId(prefix = "el"): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
}

// ----- Stroke simplification & SVG paths ------------------------------------

function roundCoord(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Filters consecutive points closer than `minDist` while capturing a live pointer stroke. */
export function thinPoints(points: readonly [number, number][], minDist = 2.5): [number, number][] {
  if (points.length <= 2) {
    return points.map(([x, y]) => [roundCoord(x), roundCoord(y)]);
  }
  const minSq = minDist * minDist;
  const first = points[0];
  if (!first) return [];
  const out: [number, number][] = [[roundCoord(first[0]), roundCoord(first[1])]];
  let last = first;
  for (let i = 1; i < points.length - 1; i += 1) {
    const pt = points[i];
    if (!pt) continue;
    const dx = pt[0] - last[0];
    const dy = pt[1] - last[1];
    if (dx * dx + dy * dy >= minSq) {
      out.push([roundCoord(pt[0]), roundCoord(pt[1])]);
      last = pt;
    }
  }
  const tail = points[points.length - 1];
  if (tail) {
    out.push([roundCoord(tail[0]), roundCoord(tail[1])]);
  }
  return out;
}

export function distanceToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function rdpIndices(
  points: readonly [number, number][],
  start: number,
  end: number,
  epsilon: number,
  keep: Uint8Array,
): void {
  if (end <= start + 1) return;
  const a = points[start];
  const b = points[end];
  if (!a || !b) return;
  let maxDist = -1;
  let maxIdx = -1;
  for (let i = start + 1; i < end; i += 1) {
    const p = points[i];
    if (!p) continue;
    const d = distanceToSegment(p[0], p[1], a[0], a[1], b[0], b[1]);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }
  if (maxDist > epsilon && maxIdx !== -1) {
    keep[maxIdx] = 1;
    rdpIndices(points, start, maxIdx, epsilon, keep);
    rdpIndices(points, maxIdx, end, epsilon, keep);
  }
}

/** Ramer-Douglas-Peucker stroke simplification with 0.1px coordinate quantization. */
export function simplifyStroke(
  points: readonly [number, number][],
  tolerance = 1.6,
): [number, number][] {
  if (points.length <= 2) {
    return points.map(([x, y]) => [roundCoord(x), roundCoord(y)]);
  }
  const thinned = thinPoints(points, Math.max(0.5, tolerance * 0.75));
  if (thinned.length <= 2) return thinned;
  const keep = new Uint8Array(thinned.length);
  keep[0] = 1;
  keep[thinned.length - 1] = 1;
  rdpIndices(thinned, 0, thinned.length - 1, tolerance, keep);
  const out: [number, number][] = [];
  for (let i = 0; i < thinned.length; i += 1) {
    const p = thinned[i];
    if (keep[i] && p) out.push([roundCoord(p[0]), roundCoord(p[1])]);
  }
  return out;
}

/** Converts polyline points to a smooth quadratic Bézier SVG path. */
export function pointsToSvgPath(points: readonly [number, number][]): string {
  if (points.length === 0) return "";
  const first = points[0];
  if (!first) return "";
  if (points.length === 1) {
    return `M ${first[0]} ${first[1]} L ${first[0] + 0.1} ${first[1]}`;
  }
  if (points.length === 2) {
    const second = points[1] ?? first;
    return `M ${first[0]} ${first[1]} L ${second[0]} ${second[1]}`;
  }
  let d = `M ${first[0]} ${first[1]}`;
  for (let i = 1; i < points.length - 1; i += 1) {
    const curr = points[i];
    const next = points[i + 1];
    if (!curr || !next) continue;
    const midX = roundCoord((curr[0] + next[0]) / 2);
    const midY = roundCoord((curr[1] + next[1]) / 2);
    d += ` Q ${curr[0]} ${curr[1]} ${midX} ${midY}`;
  }
  const last = points[points.length - 1];
  if (last) d += ` L ${last[0]} ${last[1]}`;
  return d;
}

// ----- Bounding boxes & hit testing -----------------------------------------

export function estimateTextHeight(el: Extract<WhiteboardElement, { kind: "text" }>): number {
  if (typeof el.h === "number" && el.h > 0) return el.h;
  const fontSize = el.fontSize ?? 16;
  const lineH = Math.round(fontSize * 1.45);
  const lines = Math.max(1, el.text.split("\n").length);
  return Math.max(lineH + 12, lines * lineH + 14);
}

export function getElementBounds(el: WhiteboardElement): Rect {
  switch (el.kind) {
    case "image":
    case "shape":
      return { x: el.x, y: el.y, w: Math.max(1, el.w), h: Math.max(1, el.h) };
    case "text":
      return { x: el.x, y: el.y, w: Math.max(40, el.w), h: estimateTextHeight(el) };
    case "arrow": {
      const minX = Math.min(el.x1, el.x2);
      const minY = Math.min(el.y1, el.y2);
      return {
        x: minX,
        y: minY,
        w: Math.max(1, Math.abs(el.x2 - el.x1)),
        h: Math.max(1, Math.abs(el.y2 - el.y1)),
      };
    }
    case "draw": {
      if (el.points.length === 0) return { x: 0, y: 0, w: 1, h: 1 };
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const [x, y] of el.points) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      const pad = Math.max(2, el.width / 2);
      return {
        x: minX - pad,
        y: minY - pad,
        w: Math.max(4, maxX - minX + pad * 2),
        h: Math.max(4, maxY - minY + pad * 2),
      };
    }
  }
}

export function getBoardBounds(elements: readonly WhiteboardElement[]): Rect | null {
  if (elements.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const el of elements) {
    const b = getElementBounds(el);
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
}

export function pointInElement(
  px: number,
  py: number,
  el: WhiteboardElement,
  hitMargin = 6,
): boolean {
  switch (el.kind) {
    case "image":
    case "text": {
      const b = getElementBounds(el);
      return (
        px >= b.x - hitMargin &&
        px <= b.x + b.w + hitMargin &&
        py >= b.y - hitMargin &&
        py <= b.y + b.h + hitMargin
      );
    }
    case "shape": {
      const b = getElementBounds(el);
      if (el.shape === "ellipse") {
        const cx = b.x + b.w / 2;
        const cy = b.y + b.h / 2;
        const rx = b.w / 2 + hitMargin;
        const ry = b.h / 2 + hitMargin;
        const nx = (px - cx) / rx;
        const ny = (py - cy) / ry;
        return nx * nx + ny * ny <= 1;
      }
      if (el.shape === "diamond") {
        const cx = b.x + b.w / 2;
        const cy = b.y + b.h / 2;
        const rx = b.w / 2 + hitMargin;
        const ry = b.h / 2 + hitMargin;
        return Math.abs(px - cx) / rx + Math.abs(py - cy) / ry <= 1;
      }
      return (
        px >= b.x - hitMargin &&
        px <= b.x + b.w + hitMargin &&
        py >= b.y - hitMargin &&
        py <= b.y + b.h + hitMargin
      );
    }
    case "arrow": {
      const threshold = Math.max(8, hitMargin + 3);
      if (distanceToSegment(px, py, el.x1, el.y1, el.x2, el.y2) <= threshold) return true;
      if (el.label) {
        const midX = (el.x1 + el.x2) / 2;
        const midY = (el.y1 + el.y2) / 2;
        if (Math.abs(px - midX) <= 60 && Math.abs(py - midY) <= 16) return true;
      }
      return false;
    }
    case "draw": {
      const b = getElementBounds(el);
      if (
        px < b.x - hitMargin ||
        px > b.x + b.w + hitMargin ||
        py < b.y - hitMargin ||
        py > b.y + b.h + hitMargin
      ) {
        return false;
      }
      const threshold = Math.max(el.width / 2 + hitMargin, 7);
      if (el.points.length === 1) {
        const p = el.points[0];
        return p ? Math.hypot(px - p[0], py - p[1]) <= threshold : false;
      }
      for (let i = 0; i < el.points.length - 1; i += 1) {
        const a = el.points[i];
        const c = el.points[i + 1];
        if (!a || !c) continue;
        if (distanceToSegment(px, py, a[0], a[1], c[0], c[1]) <= threshold) return true;
      }
      return false;
    }
  }
}

export function sortElementsByZ(elements: readonly WhiteboardElement[]): WhiteboardElement[] {
  return elements
    .map((el, idx) => ({ el, idx, z: el.z ?? idx }))
    .sort((a, b) => (a.z !== b.z ? a.z - b.z : a.idx - b.idx))
    .map((x) => x.el);
}

/** Returns the top-most element under `(px, py)` in world coordinates. */
export function hitTestElements(
  elements: readonly WhiteboardElement[],
  px: number,
  py: number,
  hitMargin = 6,
): WhiteboardElement | null {
  const ordered = sortElementsByZ(elements);
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const el = ordered[i];
    if (el && pointInElement(px, py, el, hitMargin)) return el;
  }
  return null;
}

// ----- Arrow geometry & shape snapping --------------------------------------

export interface SnapAnchor {
  elementId: string;
  x: number;
  y: number;
  edge: "top" | "right" | "bottom" | "left" | "center";
}

export function getSnapAnchors(el: WhiteboardElement): SnapAnchor[] {
  if (el.kind !== "shape" && el.kind !== "image" && el.kind !== "text") return [];
  const b = getElementBounds(el);
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  return [
    { elementId: el.id, x: cx, y: b.y, edge: "top" },
    { elementId: el.id, x: b.x + b.w, y: cy, edge: "right" },
    { elementId: el.id, x: cx, y: b.y + b.h, edge: "bottom" },
    { elementId: el.id, x: b.x, y: cy, edge: "left" },
    { elementId: el.id, x: cx, y: cy, edge: "center" },
  ];
}

export function findSnapTarget(
  elements: readonly WhiteboardElement[],
  px: number,
  py: number,
  snapRadius = 18,
  excludeId?: string,
): SnapAnchor | null {
  let best: SnapAnchor | null = null;
  let bestDist = snapRadius;
  for (const el of elements) {
    if (el.id === excludeId) continue;
    for (const anchor of getSnapAnchors(el)) {
      const d = Math.hypot(px - anchor.x, py - anchor.y);
      if (d <= bestDist) {
        bestDist = d;
        best = anchor;
      }
    }
  }
  return best;
}

/** Picks the edge anchor on `target` closest to a reference point `(refX, refY)`. */
export function nearestEdgeAnchor(
  target: WhiteboardElement,
  refX: number,
  refY: number,
): { x: number; y: number } {
  const anchors = getSnapAnchors(target).filter((a) => a.edge !== "center");
  if (anchors.length === 0) {
    const b = getElementBounds(target);
    return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
  }
  let best = anchors[0] as SnapAnchor;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const a of anchors) {
    const d = Math.hypot(refX - a.x, refY - a.y);
    if (d < bestDist) {
      bestDist = d;
      best = a;
    }
  }
  return { x: best.x, y: best.y };
}

export interface ArrowGeometry {
  length: number;
  angle: number;
  midX: number;
  midY: number;
  /** Three vertices `[tip, leftWing, rightWing]` forming a crisp directional arrowhead. */
  headPoints: [[number, number], [number, number], [number, number]];
  /** Line endpoint pulled back slightly so the stroke doesn't poke past the arrowhead tip. */
  lineEndX: number;
  lineEndY: number;
}

export function computeArrowGeometry(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  headLen = 11,
  headHalfAngle = 0.44,
): ArrowGeometry {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const length = Math.hypot(dx, dy);
  const angle = Math.atan2(dy, dx);
  const effectiveLen = Math.min(headLen, Math.max(4, length * 0.45));
  const left: [number, number] = [
    roundCoord(x2 - effectiveLen * Math.cos(angle - headHalfAngle)),
    roundCoord(y2 - effectiveLen * Math.sin(angle - headHalfAngle)),
  ];
  const right: [number, number] = [
    roundCoord(x2 - effectiveLen * Math.cos(angle + headHalfAngle)),
    roundCoord(y2 - effectiveLen * Math.sin(angle + headHalfAngle)),
  ];
  const pullback = Math.min(effectiveLen * 0.65, length);
  return {
    length,
    angle,
    midX: roundCoord((x1 + x2) / 2),
    midY: roundCoord((y1 + y2) / 2),
    headPoints: [[roundCoord(x2), roundCoord(y2)], left, right],
    lineEndX: length > 0 ? roundCoord(x2 - pullback * Math.cos(angle)) : roundCoord(x2),
    lineEndY: length > 0 ? roundCoord(y2 - pullback * Math.sin(angle)) : roundCoord(y2),
  };
}

// ----- Immutable element mutations ------------------------------------------

export function nextZ(elements: readonly WhiteboardElement[]): number {
  let maxZ = 0;
  for (let i = 0; i < elements.length; i += 1) {
    const z = elements[i]?.z ?? i;
    if (z > maxZ) maxZ = z;
  }
  return maxZ + 1;
}

export function createShapeElement(input: {
  shape: ShapeKind;
  x: number;
  y: number;
  w: number;
  h: number;
  label?: string;
  color?: string;
  fill?: string;
  z?: number;
  id?: string;
}): Extract<WhiteboardElement, { kind: "shape" }> {
  return {
    id: input.id ?? createElementId("shp"),
    kind: "shape",
    shape: input.shape,
    x: roundCoord(input.x),
    y: roundCoord(input.y),
    w: roundCoord(Math.max(24, input.w)),
    h: roundCoord(Math.max(24, input.h)),
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.fill !== undefined ? { fill: input.fill } : {}),
    ...(input.z !== undefined ? { z: input.z } : {}),
  };
}

export function createTextElement(input: {
  x: number;
  y: number;
  w?: number;
  h?: number;
  text?: string;
  color?: string;
  bg?: string;
  fontSize?: number;
  z?: number;
  id?: string;
}): Extract<WhiteboardElement, { kind: "text" }> {
  return {
    id: input.id ?? createElementId("txt"),
    kind: "text",
    x: roundCoord(input.x),
    y: roundCoord(input.y),
    w: roundCoord(Math.max(80, input.w ?? 200)),
    ...(input.h !== undefined ? { h: roundCoord(input.h) } : {}),
    text: input.text ?? "",
    color: input.color ?? "ink",
    ...(input.bg !== undefined ? { bg: input.bg } : {}),
    fontSize: input.fontSize ?? 16,
    ...(input.z !== undefined ? { z: input.z } : {}),
  };
}

export function createDrawElement(input: {
  points: readonly [number, number][];
  color?: string;
  width?: number;
  z?: number;
  id?: string;
  simplify?: boolean;
}): Extract<WhiteboardElement, { kind: "draw" }> {
  const pts =
    input.simplify === false
      ? input.points.map(([x, y]): [number, number] => [roundCoord(x), roundCoord(y)])
      : simplifyStroke(input.points);
  return {
    id: input.id ?? createElementId("drw"),
    kind: "draw",
    points: pts,
    color: input.color ?? "ink",
    width: input.width ?? 2,
    ...(input.z !== undefined ? { z: input.z } : {}),
  };
}

export function createArrowElement(input: {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  fromId?: string;
  toId?: string;
  label?: string;
  color?: string;
  z?: number;
  id?: string;
}): Extract<WhiteboardElement, { kind: "arrow" }> {
  return {
    id: input.id ?? createElementId("arr"),
    kind: "arrow",
    x1: roundCoord(input.x1),
    y1: roundCoord(input.y1),
    x2: roundCoord(input.x2),
    y2: roundCoord(input.y2),
    ...(input.fromId ? { fromId: input.fromId } : {}),
    ...(input.toId ? { toId: input.toId } : {}),
    ...(input.label ? { label: input.label } : {}),
    color: input.color ?? "ink",
    ...(input.z !== undefined ? { z: input.z } : {}),
  };
}

export function createImageElement(input: {
  x: number;
  y: number;
  w: number;
  h: number;
  src?: string;
  blobHash?: string;
  caption?: string;
  z?: number;
  id?: string;
}): Extract<WhiteboardElement, { kind: "image" }> {
  return {
    id: input.id ?? createElementId("img"),
    kind: "image",
    x: roundCoord(input.x),
    y: roundCoord(input.y),
    w: roundCoord(Math.max(40, input.w)),
    h: roundCoord(Math.max(40, input.h)),
    ...(input.blobHash ? { blobHash: input.blobHash } : {}),
    ...(input.src ? { src: input.src } : {}),
    ...(input.caption ? { caption: input.caption } : {}),
    ...(input.z !== undefined ? { z: input.z } : {}),
  };
}

export function moveElement(el: WhiteboardElement, dx: number, dy: number): WhiteboardElement {
  switch (el.kind) {
    case "image":
    case "shape":
    case "text":
      return { ...el, x: roundCoord(el.x + dx), y: roundCoord(el.y + dy) };
    case "arrow":
      return {
        ...el,
        x1: roundCoord(el.x1 + dx),
        y1: roundCoord(el.y1 + dy),
        x2: roundCoord(el.x2 + dx),
        y2: roundCoord(el.y2 + dy),
        // Moving an arrow freely detaches it from fixed endpoints
        fromId: undefined,
        toId: undefined,
      };
    case "draw":
      return {
        ...el,
        points: el.points.map(([x, y]): [number, number] => [
          roundCoord(x + dx),
          roundCoord(y + dy),
        ]),
      };
  }
}

export function resizeElement(
  el: WhiteboardElement,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  orig: Rect,
  minSize = 28,
): WhiteboardElement {
  if (el.kind === "arrow" || el.kind === "draw") return el;
  let x = orig.x;
  let y = orig.y;
  let w = orig.w;
  let h = orig.h;

  if (handle === "se") {
    w = Math.max(minSize, orig.w + dx);
    h = Math.max(minSize, orig.h + dy);
  } else if (handle === "sw") {
    const nextW = Math.max(minSize, orig.w - dx);
    x = orig.x + (orig.w - nextW);
    w = nextW;
    h = Math.max(minSize, orig.h + dy);
  } else if (handle === "ne") {
    w = Math.max(minSize, orig.w + dx);
    const nextH = Math.max(minSize, orig.h - dy);
    y = orig.y + (orig.h - nextH);
    h = nextH;
  } else if (handle === "nw") {
    const nextW = Math.max(minSize, orig.w - dx);
    const nextH = Math.max(minSize, orig.h - dy);
    x = orig.x + (orig.w - nextW);
    y = orig.y + (orig.h - nextH);
    w = nextW;
    h = nextH;
  }

  if (el.kind === "text") {
    return { ...el, x: roundCoord(x), y: roundCoord(y), w: roundCoord(w), h: roundCoord(h) };
  }
  return { ...el, x: roundCoord(x), y: roundCoord(y), w: roundCoord(w), h: roundCoord(h) };
}

/** Keeps connected arrows anchored to the nearest edges of moved/resized shapes. */
export function syncConnectedArrows(
  elements: readonly WhiteboardElement[],
  movedId: string,
): WhiteboardElement[] {
  const byId = new Map(elements.map((e) => [e.id, e]));
  const moved = byId.get(movedId);
  if (!moved) return elements as WhiteboardElement[];
  let changed = false;
  const next = elements.map((el) => {
    if (el.kind !== "arrow") return el;
    if (el.fromId !== movedId && el.toId !== movedId) return el;
    changed = true;
    const fromEl = el.fromId ? byId.get(el.fromId) : undefined;
    const toEl = el.toId ? byId.get(el.toId) : undefined;
    const refTo = toEl
      ? (() => {
          const b = getElementBounds(toEl);
          return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
        })()
      : { x: el.x2, y: el.y2 };
    const refFrom = fromEl
      ? (() => {
          const b = getElementBounds(fromEl);
          return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
        })()
      : { x: el.x1, y: el.y1 };
    const start = fromEl ? nearestEdgeAnchor(fromEl, refTo.x, refTo.y) : { x: el.x1, y: el.y1 };
    const end = toEl ? nearestEdgeAnchor(toEl, refFrom.x, refFrom.y) : { x: el.x2, y: el.y2 };
    return {
      ...el,
      x1: roundCoord(start.x),
      y1: roundCoord(start.y),
      x2: roundCoord(end.x),
      y2: roundCoord(end.y),
    };
  });
  return changed ? next : (elements as WhiteboardElement[]);
}

export function deleteElements(
  elements: readonly WhiteboardElement[],
  ids: ReadonlySet<string> | readonly string[],
): WhiteboardElement[] {
  const idSet = ids instanceof Set ? ids : new Set(ids);
  return elements
    .filter((el) => !idSet.has(el.id))
    .map((el) => {
      if (el.kind !== "arrow") return el;
      const detachFrom = el.fromId && idSet.has(el.fromId);
      const detachTo = el.toId && idSet.has(el.toId);
      if (!detachFrom && !detachTo) return el;
      const copy = { ...el };
      if (detachFrom) delete copy.fromId;
      if (detachTo) delete copy.toId;
      return copy;
    });
}

// ----- Undo / Redo history stack --------------------------------------------

export interface HistoryState<T> {
  past: T[];
  present: T;
  future: T[];
}

export function createHistory<T>(initial: T): HistoryState<T> {
  return { past: [], present: initial, future: [] };
}

export function pushHistory<T>(state: HistoryState<T>, next: T, maxDepth = 100): HistoryState<T> {
  const nextPast = [...state.past, state.present];
  if (nextPast.length > maxDepth) {
    nextPast.splice(0, nextPast.length - maxDepth);
  }
  return { past: nextPast, present: next, future: [] };
}

export function undoHistory<T>(state: HistoryState<T>): HistoryState<T> {
  if (state.past.length === 0) return state;
  const previous = state.past[state.past.length - 1] as T;
  return {
    past: state.past.slice(0, -1),
    present: previous,
    future: [state.present, ...state.future],
  };
}

export function redoHistory<T>(state: HistoryState<T>): HistoryState<T> {
  if (state.future.length === 0) return state;
  const next = state.future[0] as T;
  return {
    past: [...state.past, state.present],
    present: next,
    future: state.future.slice(1),
  };
}

export function canUndo<T>(state: HistoryState<T>): boolean {
  return state.past.length > 0;
}

export function canRedo<T>(state: HistoryState<T>): boolean {
  return state.future.length > 0;
}

// ----- Serialization & validation -------------------------------------------

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

const VALID_SHAPES = new Set<ShapeKind>(["rect", "round", "ellipse", "diamond", "sticky"]);

export function sanitizeElement(raw: unknown): WhiteboardElement | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" && r.id.trim() ? r.id : createElementId();
  const z = isFiniteNum(r.z) ? r.z : undefined;
  switch (r.kind) {
    case "image": {
      if (!isFiniteNum(r.x) || !isFiniteNum(r.y) || !isFiniteNum(r.w) || !isFiniteNum(r.h)) {
        return null;
      }
      const blobHash = typeof r.blobHash === "string" && r.blobHash ? r.blobHash : undefined;
      const src = typeof r.src === "string" && r.src ? r.src : undefined;
      const caption = typeof r.caption === "string" ? r.caption : undefined;
      return {
        id,
        kind: "image",
        x: roundCoord(r.x),
        y: roundCoord(r.y),
        w: roundCoord(Math.max(16, r.w)),
        h: roundCoord(Math.max(16, r.h)),
        ...(blobHash ? { blobHash } : {}),
        ...(src ? { src } : {}),
        ...(caption !== undefined ? { caption } : {}),
        ...(z !== undefined ? { z } : {}),
      };
    }
    case "draw": {
      if (!Array.isArray(r.points)) return null;
      const pts: [number, number][] = [];
      for (const p of r.points) {
        if (Array.isArray(p) && p.length >= 2 && isFiniteNum(p[0]) && isFiniteNum(p[1])) {
          pts.push([roundCoord(p[0]), roundCoord(p[1])]);
        }
      }
      if (pts.length === 0) return null;
      return {
        id,
        kind: "draw",
        points: pts,
        color: typeof r.color === "string" && r.color ? r.color : "ink",
        width: isFiniteNum(r.width) ? Math.max(1, Math.min(32, r.width)) : 2,
        ...(z !== undefined ? { z } : {}),
      };
    }
    case "text": {
      if (!isFiniteNum(r.x) || !isFiniteNum(r.y) || !isFiniteNum(r.w)) return null;
      return {
        id,
        kind: "text",
        x: roundCoord(r.x),
        y: roundCoord(r.y),
        w: roundCoord(Math.max(40, r.w)),
        ...(isFiniteNum(r.h) ? { h: roundCoord(r.h) } : {}),
        text: typeof r.text === "string" ? r.text : "",
        ...(typeof r.color === "string" ? { color: r.color } : {}),
        ...(typeof r.bg === "string" ? { bg: r.bg } : {}),
        ...(isFiniteNum(r.fontSize) ? { fontSize: r.fontSize } : {}),
        ...(z !== undefined ? { z } : {}),
      };
    }
    case "shape": {
      if (
        !isFiniteNum(r.x) ||
        !isFiniteNum(r.y) ||
        !isFiniteNum(r.w) ||
        !isFiniteNum(r.h) ||
        typeof r.shape !== "string" ||
        !VALID_SHAPES.has(r.shape as ShapeKind)
      ) {
        return null;
      }
      return {
        id,
        kind: "shape",
        shape: r.shape as ShapeKind,
        x: roundCoord(r.x),
        y: roundCoord(r.y),
        w: roundCoord(Math.max(16, r.w)),
        h: roundCoord(Math.max(16, r.h)),
        ...(typeof r.label === "string" ? { label: r.label } : {}),
        ...(typeof r.color === "string" ? { color: r.color } : {}),
        ...(typeof r.fill === "string" ? { fill: r.fill } : {}),
        ...(z !== undefined ? { z } : {}),
      };
    }
    case "arrow": {
      if (!isFiniteNum(r.x1) || !isFiniteNum(r.y1) || !isFiniteNum(r.x2) || !isFiniteNum(r.y2)) {
        return null;
      }
      return {
        id,
        kind: "arrow",
        x1: roundCoord(r.x1),
        y1: roundCoord(r.y1),
        x2: roundCoord(r.x2),
        y2: roundCoord(r.y2),
        ...(typeof r.fromId === "string" && r.fromId ? { fromId: r.fromId } : {}),
        ...(typeof r.toId === "string" && r.toId ? { toId: r.toId } : {}),
        ...(typeof r.label === "string" ? { label: r.label } : {}),
        ...(typeof r.color === "string" ? { color: r.color } : {}),
        ...(z !== undefined ? { z } : {}),
      };
    }
    default:
      return null;
  }
}

export function serializeBoard(
  elements: readonly WhiteboardElement[],
  updatedBy?: string,
): DesignBoard {
  const cleaned: WhiteboardElement[] = [];
  for (const el of elements) {
    const sanitized = sanitizeElement(el);
    if (!sanitized) continue;
    // Never serialize transient blob: object URLs when a persisted blobHash or fallback exists.
    if (sanitized.kind === "image" && sanitized.src?.startsWith("blob:") && sanitized.blobHash) {
      const { src: _drop, ...rest } = sanitized;
      cleaned.push(rest);
    } else {
      cleaned.push(sanitized);
    }
  }
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    ...(updatedBy ? { updatedBy } : {}),
    elements: cleaned,
  };
}

export function parseBoard(raw: unknown): DesignBoard | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.elements)) return null;
  const elements: WhiteboardElement[] = [];
  for (const item of obj.elements) {
    const el = sanitizeElement(item);
    if (el) elements.push(el);
  }
  return {
    version: 1,
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : new Date().toISOString(),
    ...(typeof obj.updatedBy === "string" ? { updatedBy: obj.updatedBy } : {}),
    elements,
  };
}

export function elementsSignature(elements: readonly WhiteboardElement[]): string {
  return JSON.stringify(elements);
}

// ----- Local fallback store (demo mode / older fkd) -------------------------

const localBoards = new Map<string, DesignBoard>();
const localDesigns = new Map<string, ExtendedDesignDetail>();
const previewUrlByHash = new Map<string, string>();

export function getLocalBoard(designId: string): DesignBoard | undefined {
  return localBoards.get(designId);
}

export function setLocalBoard(designId: string, board: DesignBoard): void {
  localBoards.set(designId, board);
  const existing = localDesigns.get(designId);
  if (existing) {
    localDesigns.set(designId, {
      ...existing,
      board,
      elementCount: board.elements.length,
      updatedAt: board.updatedAt,
    });
  }
}

export function saveLocalDesign(design: ExtendedDesignDetail): void {
  localDesigns.set(design.id, design);
  if (design.board) localBoards.set(design.id, design.board);
}

export function getLocalDesign(id: string): ExtendedDesignDetail | undefined {
  return localDesigns.get(id);
}

export function listLocalDesigns(): ExtendedDesignDetail[] {
  return [...localDesigns.values()];
}

export function rememberBlobPreview(hash: string, objectUrl: string): void {
  previewUrlByHash.set(hash, objectUrl);
}

export function resolveImageSrc(
  el: Extract<WhiteboardElement, { kind: "image" }>,
  baseUrl: string,
): string | undefined {
  if (el.blobHash) {
    const cached = previewUrlByHash.get(el.blobHash);
    if (cached) return cached;
    if (el.src) return el.src;
    if (baseUrl && !baseUrl.includes("demo.fkd")) {
      return `${baseUrl.replace(/\/+$/, "")}/api/v1/blobs/${encodeURIComponent(el.blobHash)}`;
    }
  }
  return el.src;
}

// ----- Image fitting & data URL fallback ------------------------------------

export function fitImageDimensions(
  natW: number,
  natH: number,
  maxW = 460,
  maxH = 340,
): { w: number; h: number } {
  if (natW <= 0 || natH <= 0) return { w: 320, h: 220 };
  const scale = Math.min(1, maxW / natW, maxH / natH);
  return {
    w: Math.max(64, Math.round(natW * scale)),
    h: Math.max(64, Math.round(natH * scale)),
  };
}

export function measureImageUrl(url: string): Promise<{ w: number; h: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth || 320, h: img.naturalHeight || 220 });
    img.onerror = () => resolve({ w: 320, h: 220 });
    img.src = url;
  });
}

/** Compresses a pasted/dropped image Blob to a compact data URL fallback. */
export async function blobToCompressedDataUrl(
  file: Blob,
  maxDim = 1400,
  quality = 0.84,
): Promise<{ dataUrl: string; w: number; h: number }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image decode failed"));
      el.src = objectUrl;
    });
    const natW = img.naturalWidth || 320;
    const natH = img.naturalHeight || 220;
    const scale = Math.min(1, maxDim / Math.max(natW, natH));
    const targetW = Math.max(1, Math.round(natW * scale));
    const targetH = Math.max(1, Math.round(natH * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.drawImage(img, 0, 0, targetW, targetH);
      const mime = file.type === "image/png" ? "image/png" : "image/jpeg";
      const dataUrl = canvas.toDataURL(mime, quality);
      return { dataUrl, w: natW, h: natH };
    }
    const fallbackUrl = await readBlobAsDataUrl(file);
    return { dataUrl: fallbackUrl, w: natW, h: natH };
  } catch {
    const fallbackUrl = await readBlobAsDataUrl(file);
    return { dataUrl: fallbackUrl, w: 320, h: 220 };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("File read failed"));
    reader.readAsDataURL(blob);
  });
}
