import { describe, expect, it } from "vitest";
import {
  canRedo,
  canUndo,
  computeArrowGeometry,
  createArrowElement,
  createDrawElement,
  createHistory,
  createImageElement,
  createShapeElement,
  createTextElement,
  deleteElements,
  distanceToSegment,
  findSnapTarget,
  fitImageDimensions,
  getBoardBounds,
  getElementBounds,
  getLocalBoard,
  getSnapAnchors,
  hitTestElements,
  moveElement,
  nearestEdgeAnchor,
  parseBoard,
  pointInElement,
  pointsToSvgPath,
  pushHistory,
  redoHistory,
  rememberBlobPreview,
  resizeElement,
  resolveImageSrc,
  serializeBoard,
  setLocalBoard,
  simplifyStroke,
  syncConnectedArrows,
  thinPoints,
  undoHistory,
  type WhiteboardElement,
} from "../src/lib/whiteboard";

describe("whiteboard stroke simplification & SVG paths", () => {
  it("thins dense points while preserving endpoints", () => {
    const raw: [number, number][] = [
      [0, 0],
      [0.5, 0.2],
      [1.0, 0.4],
      [10, 0],
      [10.3, 0.2],
      [20, 10],
    ];
    const thinned = thinPoints(raw, 2.5);
    expect(thinned[0]).toEqual([0, 0]);
    expect(thinned[thinned.length - 1]).toEqual([20, 10]);
    expect(thinned.length).toBeLessThan(raw.length);
  });

  it("simplifies collinear strokes via Ramer-Douglas-Peucker to two endpoints", () => {
    const line: [number, number][] = Array.from({ length: 40 }, (_, i) => [i * 5, i * 2]);
    const simplified = simplifyStroke(line, 1.5);
    expect(simplified).toEqual([
      [0, 0],
      [195, 78],
    ]);
  });

  it("preserves sharp corners during RDP simplification", () => {
    const lShape: [number, number][] = [
      [0, 0],
      [25, 0],
      [50, 0],
      [75, 0],
      [100, 0],
      [100, 30],
      [100, 60],
      [100, 100],
    ];
    const simplified = simplifyStroke(lShape, 1.5);
    expect(simplified).toEqual([
      [0, 0],
      [100, 0],
      [100, 100],
    ]);
  });

  it("produces smooth SVG paths for 0, 1, 2, and multi-point strokes", () => {
    expect(pointsToSvgPath([])).toBe("");
    expect(pointsToSvgPath([[10, 20]])).toContain("M 10 20");
    expect(
      pointsToSvgPath([
        [0, 0],
        [50, 25],
      ]),
    ).toBe("M 0 0 L 50 25");
    const curve = pointsToSvgPath([
      [0, 0],
      [20, 40],
      [60, 10],
      [100, 50],
    ]);
    expect(curve).toContain("M 0 0");
    expect(curve).toContain(" Q ");
    expect(curve).toContain(" L 100 50");
  });
});

describe("whiteboard bounding boxes & hit testing", () => {
  it("computes accurate element and aggregate board bounds", () => {
    const rect = createShapeElement({ id: "r1", shape: "rect", x: 100, y: 50, w: 120, h: 60 });
    const stroke = createDrawElement({
      id: "d1",
      points: [
        [10, 20],
        [40, 80],
      ],
      width: 4,
      simplify: false,
    });
    const arrow = createArrowElement({ id: "a1", x1: 300, y1: 10, x2: 200, y2: 200 });

    expect(getElementBounds(rect)).toEqual({ x: 100, y: 50, w: 120, h: 60 });
    expect(getElementBounds(stroke)).toEqual({ x: 8, y: 18, w: 34, h: 64 });
    expect(getElementBounds(arrow)).toEqual({ x: 200, y: 10, w: 100, h: 190 });

    const board = getBoardBounds([rect, stroke, arrow]);
    expect(board).toEqual({ x: 8, y: 10, w: 292, h: 190 });
    expect(getBoardBounds([])).toBeNull();
  });

  it("hit-tests ellipse, diamond, arrow, and freehand strokes accurately", () => {
    const ellipse = createShapeElement({
      id: "e1",
      shape: "ellipse",
      x: 0,
      y: 0,
      w: 100,
      h: 100,
    });
    expect(pointInElement(50, 50, ellipse, 0)).toBe(true);
    expect(pointInElement(2, 2, ellipse, 0)).toBe(false);

    const diamond = createShapeElement({
      id: "dm1",
      shape: "diamond",
      x: 0,
      y: 0,
      w: 100,
      h: 100,
    });
    expect(pointInElement(50, 50, diamond, 0)).toBe(true);
    expect(pointInElement(10, 10, diamond, 0)).toBe(false);

    const arrow = createArrowElement({ id: "a1", x1: 0, y1: 0, x2: 100, y2: 0 });
    expect(pointInElement(50, 4, arrow, 4)).toBe(true);
    expect(pointInElement(50, 30, arrow, 4)).toBe(false);

    const stroke = createDrawElement({
      id: "s1",
      points: [
        [0, 0],
        [50, 50],
      ],
      width: 2,
      simplify: false,
    });
    expect(pointInElement(25, 25, stroke, 4)).toBe(true);
    expect(pointInElement(0, 50, stroke, 4)).toBe(false);
  });

  it("returns the top-most element by z-index in hitTestElements", () => {
    const back = createShapeElement({
      id: "back",
      shape: "rect",
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      z: 1,
    });
    const front = createShapeElement({
      id: "front",
      shape: "rect",
      x: 20,
      y: 20,
      w: 100,
      h: 100,
      z: 5,
    });
    expect(hitTestElements([front, back], 50, 50)?.id).toBe("front");
    expect(hitTestElements([front, back], 5, 5)?.id).toBe("back");
    expect(hitTestElements([front, back], 250, 250)).toBeNull();
  });

  it("computes perpendicular distance to line segments", () => {
    expect(distanceToSegment(5, 5, 0, 0, 10, 0)).toBeCloseTo(5, 4);
    expect(distanceToSegment(-3, 4, 0, 0, 10, 0)).toBeCloseTo(5, 4);
  });
});

describe("whiteboard element mutations (create, move, resize, delete)", () => {
  it("moves rect, draw, and arrow elements cleanly", () => {
    const shape = createShapeElement({ id: "s1", shape: "round", x: 10, y: 20, w: 100, h: 60 });
    const movedShape = moveElement(shape, 15, -5);
    expect(movedShape).toMatchObject({ x: 25, y: 15, w: 100, h: 60 });

    const draw = createDrawElement({
      id: "d1",
      points: [
        [10, 10],
        [30, 40],
      ],
      simplify: false,
    });
    const movedDraw = moveElement(draw, -5, 10);
    expect(movedDraw.kind === "draw" && movedDraw.points).toEqual([
      [5, 20],
      [25, 50],
    ]);

    const arrow = createArrowElement({
      id: "a1",
      x1: 0,
      y1: 0,
      x2: 40,
      y2: 20,
      fromId: "s1",
    });
    const movedArrow = moveElement(arrow, 10, 10);
    expect(movedArrow).toMatchObject({ x1: 10, y1: 10, x2: 50, y2: 30, fromId: undefined });
  });

  it("resizes elements from all four corners with minimum size clamp", () => {
    const img = createImageElement({ id: "i1", x: 100, y: 100, w: 200, h: 120, src: "data:x" });
    const orig = getElementBounds(img);

    expect(resizeElement(img, "se", 40, 30, orig)).toMatchObject({
      x: 100,
      y: 100,
      w: 240,
      h: 150,
    });
    expect(resizeElement(img, "nw", 20, 10, orig)).toMatchObject({
      x: 120,
      y: 110,
      w: 180,
      h: 110,
    });
    // Clamp when shrinking past minSize (28)
    const clamped = resizeElement(img, "nw", 500, 500, orig, 30);
    expect(clamped).toMatchObject({ x: 270, y: 190, w: 30, h: 30 });
  });

  it("deletes elements and detaches connected arrow references", () => {
    const boxA = createShapeElement({ id: "boxA", shape: "rect", x: 0, y: 0, w: 100, h: 60 });
    const boxB = createShapeElement({ id: "boxB", shape: "rect", x: 200, y: 0, w: 100, h: 60 });
    const arrow = createArrowElement({
      id: "arr1",
      x1: 100,
      y1: 30,
      x2: 200,
      y2: 30,
      fromId: "boxA",
      toId: "boxB",
    });

    const after = deleteElements([boxA, boxB, arrow], ["boxA"]);
    expect(after.map((e) => e.id)).toEqual(["boxB", "arr1"]);
    const remainingArrow = after.find((e) => e.id === "arr1");
    expect(remainingArrow?.kind === "arrow" && remainingArrow.fromId).toBeUndefined();
    expect(remainingArrow?.kind === "arrow" && remainingArrow.toId).toBe("boxB");
  });
});

describe("whiteboard arrow geometry & shape snapping", () => {
  it("computes arrowhead vertices and midpoint accurately", () => {
    const geom = computeArrowGeometry(0, 0, 100, 0, 12);
    expect(geom.length).toBeCloseTo(100, 4);
    expect(geom.angle).toBeCloseTo(0, 4);
    expect(geom.midX).toBe(50);
    expect(geom.midY).toBe(0);
    expect(geom.headPoints[0]).toEqual([100, 0]);
    // Both wings lie behind x=100, symmetric above and below y=0
    expect(geom.headPoints[1][0]).toBeLessThan(100);
    expect(geom.headPoints[2][0]).toBeLessThan(100);
    expect(geom.headPoints[1][1]).toBeCloseTo(-geom.headPoints[2][1], 1);
    expect(geom.lineEndX).toBeLessThan(100);
  });

  it("snaps arrows to shape anchors and updates endpoints when shapes move", () => {
    const left = createShapeElement({ id: "left", shape: "rect", x: 0, y: 0, w: 100, h: 60 });
    const right = createShapeElement({ id: "right", shape: "rect", x: 220, y: 0, w: 100, h: 60 });

    const anchors = getSnapAnchors(left);
    expect(anchors).toHaveLength(5);

    const snapped = findSnapTarget([left, right], 103, 31, 16);
    expect(snapped).toMatchObject({ elementId: "left", edge: "right", x: 100, y: 30 });

    const arrow = createArrowElement({
      id: "conn",
      x1: 100,
      y1: 30,
      x2: 220,
      y2: 30,
      fromId: "left",
      toId: "right",
    });

    const movedRight = moveElement(right, 0, 140);
    const synced = syncConnectedArrows([left, movedRight, arrow], "right");
    const updatedArrow = synced.find((e) => e.id === "conn");
    expect(updatedArrow?.kind).toBe("arrow");
    if (updatedArrow?.kind === "arrow") {
      const expectedEnd = nearestEdgeAnchor(movedRight, 50, 30);
      expect(updatedArrow.x2).toBe(expectedEnd.x);
      expect(updatedArrow.y2).toBe(expectedEnd.y);
    }
  });
});

describe("whiteboard undo/redo history stack", () => {
  it("supports push, undo, redo, branch truncation, and max depth", () => {
    let h = createHistory<string[]>(["v0"]);
    expect(canUndo(h)).toBe(false);
    expect(canRedo(h)).toBe(false);

    h = pushHistory(h, ["v0", "v1"]);
    h = pushHistory(h, ["v0", "v1", "v2"]);
    expect(canUndo(h)).toBe(true);
    expect(h.present).toEqual(["v0", "v1", "v2"]);

    h = undoHistory(h);
    expect(h.present).toEqual(["v0", "v1"]);
    expect(canRedo(h)).toBe(true);

    h = undoHistory(h);
    expect(h.present).toEqual(["v0"]);
    expect(canUndo(h)).toBe(false);

    // Extra undo is a safe no-op
    expect(undoHistory(h)).toBe(h);

    h = redoHistory(h);
    expect(h.present).toEqual(["v0", "v1"]);

    // Pushing after undo clears future stack
    h = pushHistory(h, ["v0", "v1", "v2-alt"]);
    expect(canRedo(h)).toBe(false);
    expect(h.present).toEqual(["v0", "v1", "v2-alt"]);

    // Max depth caps past length
    let capped = createHistory(0);
    for (let i = 1; i <= 10; i += 1) {
      capped = pushHistory(capped, i, 3);
    }
    expect(capped.past).toEqual([7, 8, 9]);
    expect(capped.present).toBe(10);
  });
});

describe("whiteboard JSON serialization round-trip & helpers", () => {
  it("round-trips all 5 element kinds cleanly and strips transient blob URLs", () => {
    const items: WhiteboardElement[] = [
      createImageElement({
        id: "img1",
        x: 10,
        y: 20,
        w: 300,
        h: 200,
        blobHash: "sha256:abc123",
        src: "blob:http://localhost:5173/temp-uuid",
        caption: "Hero frame",
        z: 1,
      }),
      createDrawElement({
        id: "drw1",
        points: [
          [0, 0],
          [50, 25],
          [100, 10],
        ],
        color: "blue",
        width: 4,
        z: 2,
      }),
      createTextElement({
        id: "txt1",
        x: 40,
        y: 260,
        w: 220,
        text: "Architecture notes\nLine two",
        color: "ink",
        fontSize: 16,
        z: 3,
      }),
      createShapeElement({
        id: "shp1",
        shape: "sticky",
        x: 360,
        y: 20,
        w: 200,
        h: 140,
        label: "Follow up on latency",
        color: "amber",
        z: 4,
      }),
      createArrowElement({
        id: "arr1",
        x1: 310,
        y1: 120,
        x2: 360,
        y2: 90,
        fromId: "img1",
        toId: "shp1",
        label: "feeds into",
        color: "emerald",
        z: 5,
      }),
    ];

    const serialized = serializeBoard(items, "human");
    const json = JSON.stringify(serialized);
    const parsed = parseBoard(JSON.parse(json));

    expect(parsed).not.toBeNull();
    expect(parsed?.version).toBe(1);
    expect(parsed?.updatedBy).toBe("human");
    expect(parsed?.elements).toHaveLength(5);

    const parsedImg = parsed?.elements[0];
    expect(parsedImg?.kind).toBe("image");
    if (parsedImg?.kind === "image") {
      expect(parsedImg.blobHash).toBe("sha256:abc123");
      // Transient blob: URL was stripped when blobHash is persisted
      expect(parsedImg.src).toBeUndefined();
      expect(parsedImg.caption).toBe("Hero frame");
    }

    // Invalid elements are safely ignored on parse
    const mixed = parseBoard({
      version: 1,
      updatedAt: "2026-01-01T00:00:00Z",
      elements: [
        { id: "bad1", kind: "unknown", x: 0 },
        { id: "bad2", kind: "shape", shape: "triangle", x: 0, y: 0, w: 10, h: 10 },
        items[3],
      ],
    });
    expect(mixed?.elements).toHaveLength(1);
    expect(mixed?.elements[0]?.id).toBe("shp1");
  });

  it("fits image dimensions preserving aspect ratio and resolves blob previews", () => {
    expect(fitImageDimensions(1920, 1080, 460, 340)).toEqual({ w: 460, h: 259 });
    expect(fitImageDimensions(200, 150, 460, 340)).toEqual({ w: 200, h: 150 });

    const img = createImageElement({
      id: "img_blob",
      x: 0,
      y: 0,
      w: 100,
      h: 100,
      blobHash: "sha256:feedface",
    });
    expect(resolveImageSrc(img, "http://127.0.0.1:4790")).toBe(
      "http://127.0.0.1:4790/api/v1/blobs/sha256%3Afeedface",
    );
    rememberBlobPreview("sha256:feedface", "blob:instant-preview");
    expect(resolveImageSrc(img, "http://127.0.0.1:4790")).toBe("blob:instant-preview");

    const board = serializeBoard([img], "human");
    setLocalBoard("dsn_test_local", board);
    expect(getLocalBoard("dsn_test_local")?.elements).toHaveLength(1);
  });
});
