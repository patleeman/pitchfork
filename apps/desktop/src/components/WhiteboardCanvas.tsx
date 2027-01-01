import {
  ArrowUpRight,
  Circle,
  Diamond,
  Hand,
  ImagePlus,
  Maximize2,
  MessageSquarePlus,
  Minus,
  MousePointer2,
  MousePointerClick,
  Pencil,
  Plus,
  RectangleHorizontal,
  Redo2,
  RotateCcw,
  Square,
  StickyNote,
  Trash2,
  Type,
  Undo2,
} from "lucide-react";
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  COLOR_SWATCHES,
  computeArrowGeometry,
  createArrowElement,
  createDrawElement,
  createShapeElement,
  createTextElement,
  deleteElements,
  estimateTextHeight,
  findSnapTarget,
  getElementBounds,
  moveElement,
  nextZ,
  pointsToSvgPath,
  type Rect,
  type ResizeHandle,
  resizeElement,
  resolveImageSrc,
  resolveShapeFill,
  resolveStrokeColor,
  type ShapeKind,
  type SnapAnchor,
  STROKE_WIDTHS,
  type StrokeWidth,
  sortElementsByZ,
  syncConnectedArrows,
  TEXT_SIZES,
  thinPoints,
  type WhiteboardElement,
  type WhiteboardTool,
} from "../lib/whiteboard";
import { Button } from "./ui/button";
import { cn } from "./ui/utils";

export interface ViewportTransform {
  x: number;
  y: number;
  z: number;
}

export interface WhiteboardCanvasProps {
  stageRef: RefObject<HTMLDivElement | null>;
  wbWorldRef: RefObject<HTMLDivElement | null>;
  vpRef: RefObject<ViewportTransform>;
  zoomLabelRef: RefObject<HTMLSpanElement | null>;
  initZoom: number;
  baseUrl: string;

  elements: WhiteboardElement[];
  tool: WhiteboardTool;
  onToolChange: (tool: WhiteboardTool) => void;
  spaceDown: boolean;
  interactMode: boolean;
  onInteractModeChange: (v: boolean) => void;

  selectedId: string | null;
  onSelectId: (id: string | null) => void;
  editingId: string | null;
  onEditingIdChange: (id: string | null) => void;

  onCommitElements: (next: WhiteboardElement[]) => void;
  onLiveElements: (next: WhiteboardElement[]) => void;
  onInteractionChange: (active: boolean) => void;

  strokeColor: string;
  onStrokeColorChange: (color: string) => void;
  strokeWidth: StrokeWidth;
  onStrokeWidthChange: (width: StrokeWidth) => void;
  textSize: number;
  onTextSizeChange: (size: number) => void;

  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;

  onInsertImageFiles: (files: File[], worldPos?: { x: number; y: number }) => void;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onFitCanvas: () => void;
  onResetZoom: () => void;
}

type DragSession =
  | {
      kind: "move";
      id: string;
      startWorldX: number;
      startWorldY: number;
      origElements: WhiteboardElement[];
      moved: boolean;
    }
  | {
      kind: "resize";
      id: string;
      handle: ResizeHandle;
      startWorldX: number;
      startWorldY: number;
      origBounds: Rect;
      origElements: WhiteboardElement[];
      moved: boolean;
    }
  | {
      kind: "arrow-end";
      id: string;
      end: "start" | "end";
      origElements: WhiteboardElement[];
      moved: boolean;
    };

type CreateSession =
  | { kind: "draw"; points: [number, number][] }
  | { kind: "shape"; shape: ShapeKind; x1: number; y1: number; x2: number; y2: number }
  | {
      kind: "arrow";
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      fromId?: string;
      toId?: string;
    };

const SHAPE_TOOLS: readonly {
  tool: Extract<WhiteboardTool, "rect" | "round" | "ellipse" | "diamond">;
  label: string;
  icon: typeof Square;
}[] = [
  { tool: "rect", label: "Rectangle (R)", icon: Square },
  { tool: "round", label: "Rounded box", icon: RectangleHorizontal },
  { tool: "ellipse", label: "Ellipse (O)", icon: Circle },
  { tool: "diamond", label: "Diamond", icon: Diamond },
];

function isShapeTool(
  tool: WhiteboardTool,
): tool is Extract<WhiteboardTool, "rect" | "round" | "ellipse" | "diamond"> {
  return tool === "rect" || tool === "round" || tool === "ellipse" || tool === "diamond";
}

const RESIZE_HANDLES: readonly { handle: ResizeHandle; pos: string; cursor: string }[] = [
  { handle: "nw", pos: "-top-1 -left-1", cursor: "cursor-nwse-resize" },
  { handle: "ne", pos: "-top-1 -right-1", cursor: "cursor-nesw-resize" },
  { handle: "sw", pos: "-bottom-1 -left-1", cursor: "cursor-nesw-resize" },
  { handle: "se", pos: "-bottom-1 -right-1", cursor: "cursor-nwse-resize" },
];

export function WhiteboardCanvas({
  stageRef,
  wbWorldRef,
  vpRef,
  zoomLabelRef,
  initZoom,
  baseUrl,
  elements,
  tool,
  onToolChange,
  spaceDown,
  interactMode,
  onInteractModeChange,
  selectedId,
  onSelectId,
  editingId,
  onEditingIdChange,
  onCommitElements,
  onLiveElements,
  onInteractionChange,
  strokeColor,
  onStrokeColorChange,
  strokeWidth,
  onStrokeWidthChange,
  textSize,
  onTextSizeChange,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onInsertImageFiles,
  onZoomOut,
  onZoomIn,
  onFitCanvas,
  onResetZoom,
}: WhiteboardCanvasProps) {
  const [draftCreate, setDraftCreate] = useState<CreateSession | null>(null);
  const [snapIndicator, setSnapIndicator] = useState<SnapAnchor | null>(null);
  const [lastShapeTool, setLastShapeTool] =
    useState<Extract<WhiteboardTool, "rect" | "round" | "ellipse" | "diamond">>("rect");

  const dragRef = useRef<DragSession | null>(null);
  const createRef = useRef<CreateSession | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inlineEditorRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const elementsRef = useRef(elements);
  elementsRef.current = elements;

  useEffect(() => {
    if (isShapeTool(tool)) setLastShapeTool(tool);
  }, [tool]);

  useLayoutEffect(() => {
    if (!editingId) return;
    const node = inlineEditorRef.current;
    if (node && document.activeElement !== node) {
      node.focus();
    }
  }, [editingId]);

  const ordered = useMemo(() => sortElementsByZ(elements), [elements]);
  const selectedEl = useMemo(
    () => (selectedId ? (elements.find((e) => e.id === selectedId) ?? null) : null),
    [elements, selectedId],
  );

  const clientToWorld = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } => {
      const stage = stageRef.current;
      const vp = vpRef.current;
      if (!stage) return { x: 0, y: 0 };
      const rect = stage.getBoundingClientRect();
      return {
        x: (clientX - rect.left - vp.x) / vp.z,
        y: (clientY - rect.top - vp.y) / vp.z,
      };
    },
    [stageRef, vpRef],
  );

  const isCreationTool =
    !spaceDown &&
    (tool === "draw" ||
      tool === "text" ||
      tool === "sticky" ||
      tool === "arrow" ||
      isShapeTool(tool));

  const finishInteraction = useCallback(() => {
    dragRef.current = null;
    createRef.current = null;
    setDraftCreate(null);
    setSnapIndicator(null);
    onInteractionChange(false);
  }, [onInteractionChange]);

  useEffect(() => {
    const onBlur = () => {
      if (dragRef.current || createRef.current) finishInteraction();
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [finishInteraction]);

  // ----- Creation capture layer handlers ------------------------------------

  const onCapturePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!isCreationTool || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const pt = clientToWorld(e.clientX, e.clientY);

    if (tool === "text") {
      const created = createTextElement({
        x: pt.x - 4,
        y: pt.y - 12,
        w: 220,
        text: "",
        color: strokeColor,
        fontSize: textSize,
        z: nextZ(elementsRef.current),
      });
      onCommitElements([...elementsRef.current, created]);
      onSelectId(created.id);
      onEditingIdChange(created.id);
      onToolChange("select");
      return;
    }

    if (tool === "sticky") {
      const created = createShapeElement({
        shape: "sticky",
        x: pt.x - 100,
        y: pt.y - 72,
        w: 204,
        h: 148,
        label: "",
        color: "amber",
        z: nextZ(elementsRef.current),
      });
      onCommitElements([...elementsRef.current, created]);
      onSelectId(created.id);
      onEditingIdChange(created.id);
      onToolChange("select");
      return;
    }

    onSelectId(null);
    onEditingIdChange(null);
    onInteractionChange(true);
    e.currentTarget.setPointerCapture(e.pointerId);

    if (tool === "draw") {
      const session: CreateSession = { kind: "draw", points: [[pt.x, pt.y]] };
      createRef.current = session;
      setDraftCreate(session);
      return;
    }

    if (isShapeTool(tool)) {
      const session: CreateSession = {
        kind: "shape",
        shape: tool,
        x1: pt.x,
        y1: pt.y,
        x2: pt.x,
        y2: pt.y,
      };
      createRef.current = session;
      setDraftCreate(session);
      return;
    }

    if (tool === "arrow") {
      const snap = findSnapTarget(elementsRef.current, pt.x, pt.y, 20 / vpRef.current.z);
      const sx = snap ? snap.x : pt.x;
      const sy = snap ? snap.y : pt.y;
      setSnapIndicator(snap);
      const session: CreateSession = {
        kind: "arrow",
        x1: sx,
        y1: sy,
        x2: sx,
        y2: sy,
        ...(snap ? { fromId: snap.elementId } : {}),
      };
      createRef.current = session;
      setDraftCreate(session);
    }
  };

  const onCapturePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pt = clientToWorld(e.clientX, e.clientY);
    const active = createRef.current;

    if (!active) {
      if (tool === "arrow" && !spaceDown) {
        const snap = findSnapTarget(elementsRef.current, pt.x, pt.y, 20 / vpRef.current.z);
        setSnapIndicator(snap);
      } else if (snapIndicator) {
        setSnapIndicator(null);
      }
      return;
    }

    e.stopPropagation();
    if (active.kind === "draw") {
      const last = active.points[active.points.length - 1];
      const minStep = Math.max(1.2, 2.2 / vpRef.current.z);
      if (!last || Math.hypot(pt.x - last[0], pt.y - last[1]) >= minStep) {
        const next: CreateSession = { kind: "draw", points: [...active.points, [pt.x, pt.y]] };
        createRef.current = next;
        setDraftCreate(next);
      }
      return;
    }

    if (active.kind === "shape") {
      const next: CreateSession = { ...active, x2: pt.x, y2: pt.y };
      createRef.current = next;
      setDraftCreate(next);
      return;
    }

    if (active.kind === "arrow") {
      const snap = findSnapTarget(
        elementsRef.current,
        pt.x,
        pt.y,
        20 / vpRef.current.z,
        active.fromId,
      );
      setSnapIndicator(snap);
      const next: CreateSession = {
        ...active,
        x2: snap ? snap.x : pt.x,
        y2: snap ? snap.y : pt.y,
        ...(snap ? { toId: snap.elementId } : { toId: undefined }),
      };
      createRef.current = next;
      setDraftCreate(next);
    }
  };

  const onCapturePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const active = createRef.current;
    if (!active) return;
    e.stopPropagation();

    const cur = elementsRef.current;
    if (active.kind === "draw") {
      const pts = thinPoints(active.points, 1.2);
      if (pts.length >= 1) {
        const created = createDrawElement({
          points: pts,
          color: strokeColor,
          width: strokeWidth,
          z: nextZ(cur),
        });
        onCommitElements([...cur, created]);
      }
      finishInteraction();
      return;
    }

    if (active.kind === "shape") {
      const dx = Math.abs(active.x2 - active.x1);
      const dy = Math.abs(active.y2 - active.y1);
      const isClick = dx < 8 && dy < 8;
      const defaultW = active.shape === "diamond" ? 132 : 168;
      const defaultH = active.shape === "diamond" ? 104 : 88;
      const x = isClick ? active.x1 - defaultW / 2 : Math.min(active.x1, active.x2);
      const y = isClick ? active.y1 - defaultH / 2 : Math.min(active.y1, active.y2);
      const w = isClick ? defaultW : Math.max(36, dx);
      const h = isClick ? defaultH : Math.max(32, dy);
      const created = createShapeElement({
        shape: active.shape,
        x,
        y,
        w,
        h,
        label: "",
        color: strokeColor,
        z: nextZ(cur),
      });
      onCommitElements([...cur, created]);
      onSelectId(created.id);
      finishInteraction();
      return;
    }

    if (active.kind === "arrow") {
      const dist = Math.hypot(active.x2 - active.x1, active.y2 - active.y1);
      if (dist >= 10) {
        const created = createArrowElement({
          x1: active.x1,
          y1: active.y1,
          x2: active.x2,
          y2: active.y2,
          ...(active.fromId ? { fromId: active.fromId } : {}),
          ...(active.toId ? { toId: active.toId } : {}),
          color: strokeColor,
          z: nextZ(cur),
        });
        onCommitElements([...cur, created]);
        onSelectId(created.id);
      }
      finishInteraction();
    }
  };

  // ----- Select / Move / Resize / Arrow endpoint drag handlers --------------

  const startElementMove = (e: ReactPointerEvent, el: WhiteboardElement) => {
    if (spaceDown || tool !== "select" || e.button !== 0) return;
    if (editingId === el.id) return;
    e.stopPropagation();
    if (interactMode) onInteractModeChange(false);
    onEditingIdChange(null);
    onSelectId(el.id);

    const pt = clientToWorld(e.clientX, e.clientY);
    dragRef.current = {
      kind: "move",
      id: el.id,
      startWorldX: pt.x,
      startWorldY: pt.y,
      origElements: elementsRef.current,
      moved: false,
    };
    onInteractionChange(true);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const startElementResize = (
    e: ReactPointerEvent,
    el: WhiteboardElement,
    handle: ResizeHandle,
  ) => {
    if (spaceDown || e.button !== 0) return;
    e.stopPropagation();
    const pt = clientToWorld(e.clientX, e.clientY);
    dragRef.current = {
      kind: "resize",
      id: el.id,
      handle,
      startWorldX: pt.x,
      startWorldY: pt.y,
      origBounds: getElementBounds(el),
      origElements: elementsRef.current,
      moved: false,
    };
    onInteractionChange(true);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const startArrowEndpoint = (
    e: ReactPointerEvent,
    el: Extract<WhiteboardElement, { kind: "arrow" }>,
    end: "start" | "end",
  ) => {
    if (spaceDown || e.button !== 0) return;
    e.stopPropagation();
    dragRef.current = {
      kind: "arrow-end",
      id: el.id,
      end,
      origElements: elementsRef.current,
      moved: false,
    };
    onInteractionChange(true);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };

  const onDragPointerMove = (e: ReactPointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    e.stopPropagation();
    const pt = clientToWorld(e.clientX, e.clientY);

    if (drag.kind === "move") {
      const dx = pt.x - drag.startWorldX;
      const dy = pt.y - drag.startWorldY;
      if (!drag.moved && Math.hypot(dx, dy) < 1.5) return;
      drag.moved = true;
      let next = drag.origElements.map((item) =>
        item.id === drag.id ? moveElement(item, dx, dy) : item,
      );
      next = syncConnectedArrows(next, drag.id);
      onLiveElements(next);
      return;
    }

    if (drag.kind === "resize") {
      const dx = pt.x - drag.startWorldX;
      const dy = pt.y - drag.startWorldY;
      drag.moved = true;
      let next = drag.origElements.map((item) =>
        item.id === drag.id ? resizeElement(item, drag.handle, dx, dy, drag.origBounds) : item,
      );
      next = syncConnectedArrows(next, drag.id);
      onLiveElements(next);
      return;
    }

    if (drag.kind === "arrow-end") {
      drag.moved = true;
      const snap = findSnapTarget(drag.origElements, pt.x, pt.y, 20 / vpRef.current.z, drag.id);
      setSnapIndicator(snap);
      const nextX = snap ? snap.x : pt.x;
      const nextY = snap ? snap.y : pt.y;
      const next = drag.origElements.map((item) => {
        if (item.id !== drag.id || item.kind !== "arrow") return item;
        if (drag.end === "start") {
          return {
            ...item,
            x1: Math.round(nextX * 10) / 10,
            y1: Math.round(nextY * 10) / 10,
            fromId: snap?.elementId,
          };
        }
        return {
          ...item,
          x2: Math.round(nextX * 10) / 10,
          y2: Math.round(nextY * 10) / 10,
          toId: snap?.elementId,
        };
      });
      onLiveElements(next);
    }
  };

  const onDragPointerUp = (e: ReactPointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    e.stopPropagation();
    const didMove = drag.moved;
    const latest = elementsRef.current;
    finishInteraction();
    if (didMove) {
      onCommitElements(latest);
    }
  };

  // ----- Element property updaters -----------------------------------------

  const updateSelectedStyle = (patch: {
    color?: string;
    width?: StrokeWidth;
    fontSize?: number;
  }) => {
    if (!selectedEl) return;
    const next = elements.map((el) => {
      if (el.id !== selectedEl.id) return el;
      if (el.kind === "draw") {
        return {
          ...el,
          ...(patch.color ? { color: patch.color } : {}),
          ...(patch.width ? { width: patch.width } : {}),
        };
      }
      if (el.kind === "text") {
        return {
          ...el,
          ...(patch.color ? { color: patch.color } : {}),
          ...(patch.fontSize ? { fontSize: patch.fontSize } : {}),
        };
      }
      if (el.kind === "shape" || el.kind === "arrow") {
        return {
          ...el,
          ...(patch.color ? { color: patch.color } : {}),
        };
      }
      return el;
    });
    onCommitElements(next);
  };

  const updateElementText = (id: string, value: string, commit: boolean) => {
    const next = elementsRef.current.map((el) => {
      if (el.id !== id) return el;
      if (el.kind === "text") return { ...el, text: value };
      if (el.kind === "shape") return { ...el, label: value };
      if (el.kind === "arrow") return { ...el, label: value };
      if (el.kind === "image") return { ...el, caption: value };
      return el;
    });
    if (commit) onCommitElements(next);
    else onLiveElements(next);
  };

  const deleteSelected = () => {
    if (!selectedId) return;
    onCommitElements(deleteElements(elements, [selectedId]));
    onSelectId(null);
    onEditingIdChange(null);
  };

  // ----- Contextual style pill visibility ----------------------------------

  const showStyleBar =
    tool === "draw" ||
    tool === "text" ||
    tool === "arrow" ||
    isShapeTool(tool) ||
    selectedEl !== null;

  const activeColor =
    tool === "select" && selectedEl && selectedEl.kind !== "image"
      ? (selectedEl.color ?? "ink")
      : strokeColor;

  const activeWidth =
    tool === "select" && selectedEl?.kind === "draw" ? selectedEl.width : strokeWidth;

  const activeFontSize =
    tool === "select" && selectedEl?.kind === "text" ? (selectedEl.fontSize ?? 16) : textSize;

  const showSwatches =
    tool === "draw" ||
    tool === "text" ||
    tool === "arrow" ||
    isShapeTool(tool) ||
    (tool === "select" && selectedEl !== null && selectedEl.kind !== "image");

  const showStrokeWidths = tool === "draw" || (tool === "select" && selectedEl?.kind === "draw");
  const showTextSizes = tool === "text" || (tool === "select" && selectedEl?.kind === "text");
  const showShapeVariants = isShapeTool(tool);

  const canSelectElements = tool === "select" && !spaceDown;
  const ActiveShapeIcon =
    SHAPE_TOOLS.find((s) => s.tool === (isShapeTool(tool) ? tool : lastShapeTool))?.icon ?? Square;

  return (
    <>
      {/* World-space whiteboard layer synchronized 1:1 with DesignTab viewport */}
      <div
        ref={wbWorldRef}
        className="pointer-events-none absolute top-0 left-0 z-10 origin-top-left"
        style={
          {
            transform: `translate(${vpRef.current.x}px, ${vpRef.current.y}px) scale(${vpRef.current.z})`,
            "--wb-zoom": vpRef.current.z,
          } as CSSProperties
        }
      >
        {/* DOM elements: images, shapes, sticky notes, text blocks */}
        {ordered.map((el) => {
          if (el.kind === "draw" || el.kind === "arrow") return null;
          const isSelected = selectedId === el.id;
          const isEditing = editingId === el.id;

          if (el.kind === "image") {
            const imgSrc = resolveImageSrc(el, baseUrl);
            return (
              <div
                key={el.id}
                role="application"
                aria-label={el.caption ? `Image: ${el.caption}` : "Whiteboard image"}
                data-wb-id={el.id}
                data-wb-kind="image"
                className={cn(
                  "absolute flex flex-col overflow-hidden rounded-md border border-border bg-surface-raised-solid shadow-sm",
                  canSelectElements ? "pointer-events-auto cursor-move" : "pointer-events-none",
                  isSelected && "ring-2 ring-timeline-accent ring-offset-0",
                )}
                style={{ left: el.x, top: el.y, width: el.w, height: el.h }}
                onPointerDown={(e) => startElementMove(e, el)}
                onPointerMove={onDragPointerMove}
                onPointerUp={onDragPointerUp}
                onDoubleClick={(e) => {
                  if (!canSelectElements) return;
                  e.stopPropagation();
                  onSelectId(el.id);
                  onEditingIdChange(el.id);
                }}
              >
                {imgSrc ? (
                  <img
                    src={imgSrc}
                    alt={el.caption || "Whiteboard image"}
                    draggable={false}
                    className="min-h-0 flex-1 w-full object-cover select-none"
                  />
                ) : (
                  <div className="flex flex-1 items-center justify-center bg-surface-recessed text-xs text-subtle-foreground">
                    Image loading…
                  </div>
                )}
                {(el.caption || isEditing) && (
                  <div className="shrink-0 border-t border-border-seam bg-popover/90 px-2 py-1">
                    {isEditing ? (
                      <input
                        ref={(node) => {
                          if (isEditing) inlineEditorRef.current = node;
                        }}
                        type="text"
                        className="w-full bg-transparent text-[11px] text-foreground focus:outline-none"
                        placeholder="Add image caption…"
                        value={el.caption ?? ""}
                        onPointerDown={(e) => e.stopPropagation()}
                        onChange={(e) => updateElementText(el.id, e.target.value, false)}
                        onBlur={(e) => {
                          updateElementText(el.id, e.target.value, true);
                          onEditingIdChange(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === "Escape") {
                            e.currentTarget.blur();
                          }
                        }}
                      />
                    ) : (
                      <div className="truncate text-[11px] text-muted-foreground">{el.caption}</div>
                    )}
                  </div>
                )}
                {isSelected && !isEditing && (
                  <SelectionHandles
                    onResizeStart={(e, handle) => startElementResize(e, el, handle)}
                    onDragMove={onDragPointerMove}
                    onDragUp={onDragPointerUp}
                  />
                )}
              </div>
            );
          }

          if (el.kind === "text") {
            const fontSize = el.fontSize ?? 16;
            const textColor = resolveStrokeColor(el.color);
            const h = estimateTextHeight(el);
            return (
              <div
                key={el.id}
                role="application"
                aria-label="Whiteboard text block"
                data-wb-id={el.id}
                data-wb-kind="text"
                className={cn(
                  "absolute rounded-md px-2 py-1 transition-shadow",
                  canSelectElements ? "pointer-events-auto cursor-move" : "pointer-events-none",
                  isSelected && !isEditing && "ring-1.5 ring-timeline-accent",
                  isEditing && "ring-1.5 ring-timeline-accent bg-popover/80",
                  !isSelected && !isEditing && "hover:ring-1 hover:ring-border",
                )}
                style={{
                  left: el.x,
                  top: el.y,
                  width: el.w,
                  minHeight: h,
                  backgroundColor: el.bg ?? undefined,
                }}
                onPointerDown={(e) => startElementMove(e, el)}
                onPointerMove={onDragPointerMove}
                onPointerUp={onDragPointerUp}
                onDoubleClick={(e) => {
                  if (!canSelectElements) return;
                  e.stopPropagation();
                  onSelectId(el.id);
                  onEditingIdChange(el.id);
                }}
              >
                {isEditing ? (
                  <textarea
                    ref={(node) => {
                      if (isEditing) inlineEditorRef.current = node;
                    }}
                    className="block w-full resize-none bg-transparent leading-snug focus:outline-none"
                    style={{ fontSize, color: textColor, minHeight: Math.max(28, h - 8) }}
                    placeholder="Type text…"
                    value={el.text}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(e) => updateElementText(el.id, e.target.value, false)}
                    onBlur={(e) => {
                      const val = e.target.value;
                      if (!val.trim()) {
                        onCommitElements(deleteElements(elementsRef.current, [el.id]));
                        onSelectId(null);
                      } else {
                        updateElementText(el.id, val, true);
                      }
                      onEditingIdChange(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" || ((e.metaKey || e.ctrlKey) && e.key === "Enter")) {
                        e.currentTarget.blur();
                      }
                    }}
                  />
                ) : (
                  <div
                    className="whitespace-pre-wrap break-words leading-snug"
                    style={{ fontSize, color: textColor }}
                  >
                    {el.text || <span className="text-subtle-foreground opacity-60">Text</span>}
                  </div>
                )}
                {isSelected && !isEditing && (
                  <SelectionHandles
                    onResizeStart={(e, handle) => startElementResize(e, el, handle)}
                    onDragMove={onDragPointerMove}
                    onDragUp={onDragPointerUp}
                  />
                )}
              </div>
            );
          }

          // Shape (rect, round, ellipse, diamond, sticky)
          const strokeCss = resolveStrokeColor(el.color);
          const fillCss =
            el.shape === "sticky"
              ? "color-mix(in oklab, var(--attention) 19%, var(--card))"
              : resolveShapeFill(el.color, el.fill);
          const stickyBorder = "color-mix(in oklab, var(--attention) 42%, var(--border))";
          const isSvgShape = el.shape === "ellipse" || el.shape === "diamond";

          return (
            <div
              key={el.id}
              role="application"
              aria-label={el.label ? `${el.shape}: ${el.label}` : `Whiteboard ${el.shape}`}
              data-wb-id={el.id}
              data-wb-kind="shape"
              data-wb-shape={el.shape}
              className={cn(
                "absolute flex items-center justify-center",
                canSelectElements ? "pointer-events-auto cursor-move" : "pointer-events-none",
                el.shape === "sticky" && "items-start justify-start rounded-md border shadow-sm",
                el.shape === "rect" && "rounded-[4px] border-[1.5px]",
                el.shape === "round" && "rounded-[14px] border-[1.5px]",
                isSelected && "outline outline-2 outline-timeline-accent outline-offset-2",
              )}
              style={{
                left: el.x,
                top: el.y,
                width: el.w,
                height: el.h,
                ...(!isSvgShape
                  ? {
                      backgroundColor: fillCss,
                      borderColor: el.shape === "sticky" ? stickyBorder : strokeCss,
                    }
                  : {}),
              }}
              onPointerDown={(e) => startElementMove(e, el)}
              onPointerMove={onDragPointerMove}
              onPointerUp={onDragPointerUp}
              onDoubleClick={(e) => {
                if (!canSelectElements) return;
                e.stopPropagation();
                onSelectId(el.id);
                onEditingIdChange(el.id);
              }}
            >
              {el.shape === "sticky" && (
                <div
                  className="pointer-events-none absolute inset-x-0 top-0 h-1 rounded-t-[5px]"
                  style={{
                    backgroundColor: "color-mix(in oklab, var(--attention) 55%, transparent)",
                  }}
                />
              )}

              {el.shape === "ellipse" && (
                <svg
                  className="pointer-events-none absolute inset-0 size-full overflow-visible"
                  viewBox={`0 0 ${el.w} ${el.h}`}
                  aria-hidden="true"
                >
                  <ellipse
                    cx={el.w / 2}
                    cy={el.h / 2}
                    rx={Math.max(1, el.w / 2 - 1)}
                    ry={Math.max(1, el.h / 2 - 1)}
                    fill={fillCss}
                    stroke={strokeCss}
                    strokeWidth={1.6}
                  />
                </svg>
              )}

              {el.shape === "diamond" && (
                <svg
                  className="pointer-events-none absolute inset-0 size-full overflow-visible"
                  viewBox={`0 0 ${el.w} ${el.h}`}
                  aria-hidden="true"
                >
                  <polygon
                    points={`${el.w / 2},1.5 ${el.w - 1.5},${el.h / 2} ${el.w / 2},${el.h - 1.5} 1.5,${el.h / 2}`}
                    fill={fillCss}
                    stroke={strokeCss}
                    strokeWidth={1.6}
                    strokeLinejoin="round"
                  />
                </svg>
              )}

              <div
                className={cn(
                  "relative z-10 flex size-full overflow-hidden",
                  el.shape === "sticky"
                    ? "items-start p-3 pt-3.5 text-left"
                    : "items-center justify-center px-3 py-2 text-center",
                )}
              >
                {isEditing ? (
                  <textarea
                    ref={(node) => {
                      if (isEditing) inlineEditorRef.current = node;
                    }}
                    className={cn(
                      "size-full resize-none bg-transparent text-[13px] leading-snug text-foreground focus:outline-none",
                      el.shape === "sticky" ? "text-left font-normal" : "text-center font-medium",
                    )}
                    placeholder={el.shape === "sticky" ? "Write a note…" : "Label…"}
                    value={el.label ?? ""}
                    onPointerDown={(e) => e.stopPropagation()}
                    onChange={(e) => updateElementText(el.id, e.target.value, false)}
                    onBlur={(e) => {
                      updateElementText(el.id, e.target.value, true);
                      onEditingIdChange(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" || ((e.metaKey || e.ctrlKey) && e.key === "Enter")) {
                        e.currentTarget.blur();
                      }
                    }}
                  />
                ) : (
                  <span
                    className={cn(
                      "w-full whitespace-pre-wrap break-words text-[13px] leading-snug text-foreground",
                      el.shape === "sticky" ? "font-normal" : "font-medium",
                    )}
                  >
                    {el.label ||
                      (el.shape === "sticky" ? (
                        <span className="text-subtle-foreground/70">Double-click to note…</span>
                      ) : null)}
                  </span>
                )}
              </div>

              {isSelected && !isEditing && (
                <SelectionHandles
                  onResizeStart={(e, handle) => startElementResize(e, el, handle)}
                  onDragMove={onDragPointerMove}
                  onDragUp={onDragPointerUp}
                />
              )}
            </div>
          );
        })}

        {/* World-space SVG layer for freehand strokes, arrows, snap rings, and live previews */}
        <svg
          className="pointer-events-none absolute top-0 left-0 overflow-visible"
          width={1}
          height={1}
          aria-hidden="true"
        >
          {ordered.map((el) => {
            if (el.kind === "draw") {
              const isSelected = selectedId === el.id;
              const d = pointsToSvgPath(el.points);
              const bounds = isSelected ? getElementBounds(el) : null;
              return (
                <g key={el.id} data-wb-id={el.id} data-wb-kind="draw">
                  <path
                    d={d}
                    fill="none"
                    stroke="transparent"
                    strokeWidth={Math.max(14, el.width + 10)}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className={canSelectElements ? "pointer-events-auto cursor-move" : ""}
                    onPointerDown={(e) => startElementMove(e, el)}
                    onPointerMove={onDragPointerMove}
                    onPointerUp={onDragPointerUp}
                  />
                  <path
                    d={d}
                    fill="none"
                    stroke={resolveStrokeColor(el.color)}
                    strokeWidth={el.width}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  {bounds && (
                    <rect
                      x={bounds.x}
                      y={bounds.y}
                      width={bounds.w}
                      height={bounds.h}
                      rx={4}
                      fill="none"
                      stroke="var(--timeline-accent)"
                      strokeWidth={1.25}
                      strokeDasharray="4 3"
                    />
                  )}
                </g>
              );
            }

            if (el.kind === "arrow") {
              const isSelected = selectedId === el.id;
              const geom = computeArrowGeometry(el.x1, el.y1, el.x2, el.y2);
              const color = resolveStrokeColor(el.color);
              const headPts = geom.headPoints.map(([x, y]) => `${x},${y}`).join(" ");
              return (
                <g key={el.id} data-wb-id={el.id} data-wb-kind="arrow">
                  <line
                    x1={el.x1}
                    y1={el.y1}
                    x2={el.x2}
                    y2={el.y2}
                    stroke="transparent"
                    strokeWidth={14}
                    className={canSelectElements ? "pointer-events-auto cursor-move" : ""}
                    onPointerDown={(e) => {
                      if (e.detail === 2 && canSelectElements) {
                        e.stopPropagation();
                        onSelectId(el.id);
                        onEditingIdChange(el.id);
                        return;
                      }
                      startElementMove(e, el);
                    }}
                    onPointerMove={onDragPointerMove}
                    onPointerUp={onDragPointerUp}
                  />
                  <line
                    x1={el.x1}
                    y1={el.y1}
                    x2={geom.lineEndX}
                    y2={geom.lineEndY}
                    stroke={isSelected ? "var(--timeline-accent)" : color}
                    strokeWidth={2}
                    strokeLinecap="round"
                  />
                  <polygon points={headPts} fill={isSelected ? "var(--timeline-accent)" : color} />
                  {isSelected && canSelectElements && (
                    <>
                      <circle
                        cx={el.x1}
                        cy={el.y1}
                        r={5}
                        fill="var(--card)"
                        stroke="var(--timeline-accent)"
                        strokeWidth={1.75}
                        className="pointer-events-auto cursor-grab"
                        onPointerDown={(e) => startArrowEndpoint(e, el, "start")}
                        onPointerMove={onDragPointerMove}
                        onPointerUp={onDragPointerUp}
                      />
                      <circle
                        cx={el.x2}
                        cy={el.y2}
                        r={5}
                        fill="var(--card)"
                        stroke="var(--timeline-accent)"
                        strokeWidth={1.75}
                        className="pointer-events-auto cursor-grab"
                        onPointerDown={(e) => startArrowEndpoint(e, el, "end")}
                        onPointerMove={onDragPointerMove}
                        onPointerUp={onDragPointerUp}
                      />
                    </>
                  )}
                </g>
              );
            }
            return null;
          })}

          {/* Live in-progress stroke / shape / arrow preview */}
          {draftCreate?.kind === "draw" && (
            <path
              d={pointsToSvgPath(draftCreate.points)}
              fill="none"
              stroke={resolveStrokeColor(strokeColor)}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}

          {draftCreate?.kind === "shape" &&
            (() => {
              const x = Math.min(draftCreate.x1, draftCreate.x2);
              const y = Math.min(draftCreate.y1, draftCreate.y2);
              const w = Math.max(2, Math.abs(draftCreate.x2 - draftCreate.x1));
              const h = Math.max(2, Math.abs(draftCreate.y2 - draftCreate.y1));
              const stroke = resolveStrokeColor(strokeColor);
              const fill = resolveShapeFill(strokeColor);
              if (draftCreate.shape === "ellipse") {
                return (
                  <ellipse
                    cx={x + w / 2}
                    cy={y + h / 2}
                    rx={w / 2}
                    ry={h / 2}
                    fill={fill}
                    stroke={stroke}
                    strokeWidth={1.6}
                    strokeDasharray="4 3"
                  />
                );
              }
              if (draftCreate.shape === "diamond") {
                return (
                  <polygon
                    points={`${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`}
                    fill={fill}
                    stroke={stroke}
                    strokeWidth={1.6}
                    strokeDasharray="4 3"
                  />
                );
              }
              return (
                <rect
                  x={x}
                  y={y}
                  width={w}
                  height={h}
                  rx={draftCreate.shape === "round" ? 14 : 4}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={1.6}
                  strokeDasharray="4 3"
                />
              );
            })()}

          {draftCreate?.kind === "arrow" &&
            (() => {
              const geom = computeArrowGeometry(
                draftCreate.x1,
                draftCreate.y1,
                draftCreate.x2,
                draftCreate.y2,
              );
              const color = resolveStrokeColor(strokeColor);
              const headPts = geom.headPoints.map(([px, py]) => `${px},${py}`).join(" ");
              return (
                <g>
                  <line
                    x1={draftCreate.x1}
                    y1={draftCreate.y1}
                    x2={geom.lineEndX}
                    y2={geom.lineEndY}
                    stroke={color}
                    strokeWidth={2}
                    strokeLinecap="round"
                    strokeDasharray="4 3"
                  />
                  <polygon points={headPts} fill={color} />
                </g>
              );
            })()}

          {snapIndicator && (
            <circle
              cx={snapIndicator.x}
              cy={snapIndicator.y}
              r={6}
              fill="color-mix(in oklab, var(--timeline-accent) 22%, transparent)"
              stroke="var(--timeline-accent)"
              strokeWidth={1.75}
            />
          )}
        </svg>

        {/* Arrow midpoint labels & inline label editor */}
        {ordered.map((el) => {
          if (el.kind !== "arrow") return null;
          const isEditing = editingId === el.id;
          if (!el.label && !isEditing) return null;
          const midX = (el.x1 + el.x2) / 2;
          const midY = (el.y1 + el.y2) / 2;
          return (
            <div
              key={`${el.id}:lbl`}
              role="application"
              aria-label="Arrow label"
              className={cn(
                "absolute -translate-x-1/2 -translate-y-1/2 rounded border border-border bg-popover/95 px-1.5 py-0.5 text-[11px] font-medium text-foreground shadow-xs",
                canSelectElements || isEditing ? "pointer-events-auto" : "pointer-events-none",
              )}
              style={{ left: midX, top: midY }}
              onPointerDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => {
                if (!canSelectElements) return;
                e.stopPropagation();
                onSelectId(el.id);
                onEditingIdChange(el.id);
              }}
            >
              {isEditing ? (
                <input
                  ref={(node) => {
                    if (isEditing) inlineEditorRef.current = node;
                  }}
                  type="text"
                  className="w-28 bg-transparent text-center text-[11px] text-foreground focus:outline-none"
                  placeholder="Arrow label…"
                  value={el.label ?? ""}
                  onChange={(e) => updateElementText(el.id, e.target.value, false)}
                  onBlur={(e) => {
                    updateElementText(el.id, e.target.value, true);
                    onEditingIdChange(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === "Escape") {
                      e.currentTarget.blur();
                    }
                  }}
                />
              ) : (
                <span>{el.label}</span>
              )}
            </div>
          );
        })}
      </div>

      {/* Full-stage creation pointer capture overlay (active for Draw/Text/Sticky/Shapes/Arrow) */}
      {isCreationTool && !editingId && (
        <div
          role="presentation"
          data-wb-capture="1"
          className={cn(
            "absolute inset-0 z-15 bg-transparent",
            tool === "text" ? "cursor-text" : "cursor-crosshair",
          )}
          onPointerDown={onCapturePointerDown}
          onPointerMove={onCapturePointerMove}
          onPointerUp={onCapturePointerUp}
          onPointerCancel={finishInteraction}
        />
      )}

      {/* Hidden image file picker */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          const files = e.target.files ? [...e.target.files] : [];
          if (files.length > 0) onInsertImageFiles(files);
          e.target.value = "";
        }}
      />

      {/* Contextual style bar (floats calmly above bottom dock only when needed) */}
      {showStyleBar && (
        <div
          className="absolute bottom-[54px] left-1/2 z-25 flex -translate-x-1/2 items-center gap-1.5 rounded-lg border border-border bg-popover/95 px-2 py-1 text-popover-foreground shadow-sm backdrop-blur"
          onPointerDown={(e) => e.stopPropagation()}
        >
          {showShapeVariants && (
            <>
              <div className="flex items-center gap-0.5">
                {SHAPE_TOOLS.map(({ tool: sTool, label, icon: Icon }) => (
                  <Button
                    key={sTool}
                    variant="ghost"
                    size="icon-sm"
                    aria-pressed={tool === sTool}
                    aria-label={label}
                    title={label}
                    onClick={() => onToolChange(sTool)}
                  >
                    <Icon className="size-3.5" />
                  </Button>
                ))}
              </div>
              <span className="h-3.5 w-px bg-border-seam" />
            </>
          )}

          {showSwatches && (
            <fieldset className="m-0 flex items-center gap-1 border-0 p-0" aria-label="Color">
              {COLOR_SWATCHES.map((swatch) => {
                const pressed = activeColor === swatch.id || activeColor === swatch.css;
                return (
                  <button
                    key={swatch.id}
                    type="button"
                    aria-label={swatch.label}
                    aria-pressed={pressed}
                    title={swatch.label}
                    onClick={() => {
                      onStrokeColorChange(swatch.id);
                      if (tool === "select" && selectedEl)
                        updateSelectedStyle({ color: swatch.id });
                    }}
                    className={cn(
                      "flex size-4.5 cursor-pointer items-center justify-center rounded-full border transition-transform hover:scale-110",
                      pressed
                        ? "border-timeline-accent ring-1 ring-timeline-accent"
                        : "border-border-hairline",
                    )}
                  >
                    <span className="size-3 rounded-full" style={{ backgroundColor: swatch.css }} />
                  </button>
                );
              })}
            </fieldset>
          )}

          {showStrokeWidths && (
            <>
              <span className="h-3.5 w-px bg-border-seam" />
              <fieldset
                className="m-0 flex items-center gap-0.5 border-0 p-0"
                aria-label="Stroke width"
              >
                {STROKE_WIDTHS.map((w) => (
                  <Button
                    key={w}
                    variant="ghost"
                    size="icon-sm"
                    aria-pressed={activeWidth === w}
                    aria-label={`${w}px stroke`}
                    title={`${w}px stroke`}
                    onClick={() => {
                      onStrokeWidthChange(w);
                      if (tool === "select" && selectedEl?.kind === "draw") {
                        updateSelectedStyle({ width: w });
                      }
                    }}
                  >
                    <span
                      className="rounded-full bg-current"
                      style={{ width: Math.min(12, w + 3), height: Math.min(12, w + 3) }}
                    />
                  </Button>
                ))}
              </fieldset>
            </>
          )}

          {showTextSizes && (
            <>
              <span className="h-3.5 w-px bg-border-seam" />
              <fieldset
                className="m-0 flex items-center gap-0.5 border-0 p-0"
                aria-label="Text size"
              >
                {TEXT_SIZES.map((preset) => (
                  <Button
                    key={preset.id}
                    variant="ghost"
                    size="xs"
                    className="h-5 min-w-5 px-1.5 text-[11px]"
                    aria-pressed={activeFontSize === preset.size}
                    title={`Text size ${preset.label}`}
                    onClick={() => {
                      onTextSizeChange(preset.size);
                      if (tool === "select" && selectedEl?.kind === "text") {
                        updateSelectedStyle({ fontSize: preset.size });
                      }
                    }}
                  >
                    {preset.label}
                  </Button>
                ))}
              </fieldset>
            </>
          )}

          {tool === "select" && selectedEl && (
            <>
              {showSwatches && <span className="h-3.5 w-px bg-border-seam" />}
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-destructive-text hover:bg-surface-destructive"
                aria-label="Delete selected element"
                title="Delete selected (Delete)"
                onClick={deleteSelected}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </>
          )}
        </div>
      )}

      {/* Floating Bottom BB-Style Tool Dock */}
      <div
        data-wb-dock="1"
        className="no-scrollbar absolute bottom-3 left-1/2 z-25 flex max-w-[calc(100%-24px)] -translate-x-1/2 items-center gap-0.5 overflow-x-auto rounded-xl border border-border bg-popover/95 px-1.5 py-1 text-popover-foreground shadow-md backdrop-blur"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <Button
          variant="ghost"
          size="icon-sm"
          aria-pressed={tool === "select" && !interactMode}
          onClick={() => {
            onInteractModeChange(false);
            onToolChange("select");
          }}
          title="Select & move (V)"
          aria-label="Select and move"
        >
          <MousePointer2 className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          aria-pressed={tool === "pan"}
          onClick={() => {
            onInteractModeChange(false);
            onToolChange("pan");
          }}
          title="Pan canvas (H or Space + drag)"
          aria-label="Pan canvas"
        >
          <Hand className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          aria-pressed={tool === "draw"}
          onClick={() => {
            onInteractModeChange(false);
            onToolChange("draw");
          }}
          title="Freehand draw (D)"
          aria-label="Freehand draw"
        >
          <Pencil className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          aria-pressed={tool === "text"}
          onClick={() => {
            onInteractModeChange(false);
            onToolChange("text");
          }}
          title="Text block (T)"
          aria-label="Text block"
        >
          <Type className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          aria-pressed={tool === "sticky"}
          onClick={() => {
            onInteractModeChange(false);
            onToolChange("sticky");
          }}
          title="Sticky note (S)"
          aria-label="Sticky note"
        >
          <StickyNote className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          aria-pressed={isShapeTool(tool)}
          onClick={() => {
            onInteractModeChange(false);
            onToolChange(isShapeTool(tool) ? tool : lastShapeTool);
          }}
          title="Diagram shapes (R rectangle, O ellipse)"
          aria-label="Diagram shapes"
        >
          <ActiveShapeIcon className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          aria-pressed={tool === "arrow"}
          onClick={() => {
            onInteractModeChange(false);
            onToolChange("arrow");
          }}
          title="Arrow connector (A)"
          aria-label="Arrow connector"
        >
          <ArrowUpRight className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => fileInputRef.current?.click()}
          title="Insert image (or paste / drop)"
          aria-label="Insert image"
        >
          <ImagePlus className="size-3.5" />
        </Button>

        <span className="mx-0.5 h-4 w-px shrink-0 bg-border-seam" />

        <Button
          variant="ghost"
          size="icon-sm"
          aria-pressed={tool === "comment"}
          onClick={() => {
            onInteractModeChange(false);
            onToolChange(tool === "comment" ? "select" : "comment");
          }}
          title="Pin review comment on screen (C)"
          aria-label="Pin review comment"
        >
          <MessageSquarePlus className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          aria-pressed={interactMode && tool !== "comment"}
          onClick={() => {
            const next = !interactMode;
            onInteractModeChange(next);
            if (next) onToolChange("select");
          }}
          title="Interact inside live HTML screen (double-click frame)"
          aria-label="Interact with screens"
        >
          <MousePointerClick className="size-3.5" />
        </Button>

        <span className="mx-0.5 h-4 w-px shrink-0 bg-border-seam" />

        <Button
          variant="ghost"
          size="icon-sm"
          disabled={!canUndo}
          onClick={onUndo}
          title="Undo (⌘Z)"
          aria-label="Undo"
        >
          <Undo2 className="size-3.5" />
        </Button>

        <Button
          variant="ghost"
          size="icon-sm"
          disabled={!canRedo}
          onClick={onRedo}
          title="Redo (⇧⌘Z)"
          aria-label="Redo"
        >
          <Redo2 className="size-3.5" />
        </Button>

        <span className="mx-0.5 h-4 w-px shrink-0 bg-border-seam" />

        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onZoomOut}
          title="Zoom out"
          aria-label="Zoom out"
        >
          <Minus className="size-3.5" />
        </Button>
        <span
          ref={zoomLabelRef}
          className="min-w-9 text-center font-mono text-[11px] tabular-nums text-muted-foreground"
        >
          {Math.round(initZoom * 100)}%
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onZoomIn}
          title="Zoom in"
          aria-label="Zoom in"
        >
          <Plus className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onFitCanvas}
          title="Fit canvas"
          aria-label="Fit canvas"
        >
          <Maximize2 className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={onResetZoom}
          title="Reset 100%"
          aria-label="Reset zoom"
        >
          <RotateCcw className="size-3.5" />
        </Button>
      </div>
    </>
  );
}

function SelectionHandles({
  onResizeStart,
  onDragMove,
  onDragUp,
}: {
  onResizeStart: (e: ReactPointerEvent, handle: ResizeHandle) => void;
  onDragMove: (e: ReactPointerEvent) => void;
  onDragUp: (e: ReactPointerEvent) => void;
}) {
  return (
    <>
      {RESIZE_HANDLES.map(({ handle, pos, cursor }) => (
        <div
          key={handle}
          data-wb-handle={handle}
          className={cn(
            "pointer-events-auto absolute z-20 size-2.5 rounded-[2px] border-[1.5px] border-timeline-accent bg-card shadow-2xs",
            pos,
            cursor,
          )}
          onPointerDown={(e) => onResizeStart(e, handle)}
          onPointerMove={onDragMove}
          onPointerUp={onDragUp}
        />
      ))}
    </>
  );
}
