import {
  ArrowLeft,
  Check,
  Image as ImageIcon,
  Layers,
  Loader2,
  MessageSquare,
  Plus,
  X,
} from "lucide-react";
import {
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { TopicTagControl } from "../components/TopicTagControl";
import { Button } from "../components/ui/button";
import { cn } from "../components/ui/utils";
import { type ViewportTransform, WhiteboardCanvas } from "../components/WhiteboardCanvas";
import type { ReviewNote } from "../lib/api";
import {
  addDraft,
  api,
  attempt,
  data,
  effectiveTopicFilters,
  isDemo,
  notify,
  retitleTab,
  setCachedDesigns,
  setMainSurface,
  type TabProps,
  ui,
} from "../lib/app";
import { wrapSandboxedHtmlEmbed } from "../lib/design-directive";
import {
  computeDesignScreenPositions,
  DESIGN_LAYOUT_ORIGIN_X,
  DESIGN_LAYOUT_ORIGIN_Y,
  DESIGN_SCREEN_HEADER_HEIGHT,
} from "../lib/design-layout";
import { useStore } from "../lib/store";
import {
  buildTopicByDesignId,
  filterDesignsByTopicScope,
  formatTopicFiltersLabel,
} from "../lib/topics";
import { ActionButton, Stack, Text } from "../ui";
import { bytesToBase64 } from "../lib/transport";
import type { DesignComment, DesignRevision } from "../lib/types";
import {
  blobToCompressedDataUrl,
  canRedo,
  canUndo,
  createHistory,
  createImageElement,
  deleteElements,
  type ExtendedDesignDetail,
  type ExtendedDesignSummary,
  elementsSignature,
  fitImageDimensions,
  getBoardBounds,
  getLocalBoard,
  getLocalDesign,
  type HistoryState,
  listLocalDesigns,
  measureImageUrl,
  nextZ,
  parseBoard,
  pointsToSvgPath,
  pushHistory,
  redoHistory,
  rememberBlobPreview,
  resolveStrokeColor,
  type StrokeWidth,
  saveLocalDesign,
  serializeBoard,
  setLocalBoard,
  undoHistory,
  type WhiteboardElement,
  type WhiteboardTool,
} from "../lib/whiteboard";

const MIN_Z = 0.05;
const MAX_Z = 2.0;

type SaveState = "saved" | "saving" | "error";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

async function fetchDesignsList(): Promise<ExtendedDesignSummary[]> {
  let remote: ExtendedDesignSummary[] = [];
  try {
    const res = await api().raw("GET", "/api/v1/designs");
    if (res.status >= 200 && res.status < 300 && res.body) {
      const parsed = JSON.parse(res.body) as
        | ExtendedDesignSummary[]
        | { designs?: ExtendedDesignSummary[] };
      remote = Array.isArray(parsed) ? parsed : (parsed.designs ?? []);
    } else {
      remote = (await api().listDesigns()) as ExtendedDesignSummary[];
    }
  } catch {
    try {
      remote = (await api().listDesigns()) as ExtendedDesignSummary[];
    } catch {
      remote = [];
    }
  }

  const byId = new Map<string, ExtendedDesignSummary>();
  for (const d of remote) {
    const localBoard = getLocalBoard(d.id);
    const screenCount = d.screenCount ?? d.screens?.length ?? 0;
    const elementCount = localBoard
      ? localBoard.elements.length
      : (d.elementCount ?? d.board?.elements.length ?? 0);
    byId.set(d.id, {
      ...d,
      screens: d.screens ?? [],
      rounds: d.rounds ?? [],
      screenCount,
      elementCount,
      ...(localBoard ? { board: localBoard, updatedAt: localBoard.updatedAt } : {}),
    });
  }
  for (const local of listLocalDesigns()) {
    if (!byId.has(local.id)) {
      const localBoard = getLocalBoard(local.id) ?? local.board;
      byId.set(local.id, {
        ...local,
        screenCount: local.screens.length,
        elementCount: localBoard?.elements.length ?? 0,
        ...(localBoard ? { board: localBoard, updatedAt: localBoard.updatedAt } : {}),
      });
    }
  }
  return [...byId.values()].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
}

async function fetchDesignDetail(id: string): Promise<ExtendedDesignDetail | null> {
  const localOnly = getLocalDesign(id);
  try {
    const res = await api().raw("GET", `/api/v1/designs/${encodeURIComponent(id)}`);
    if (res.status >= 200 && res.status < 300 && res.body) {
      const parsed = JSON.parse(res.body) as
        | ExtendedDesignDetail
        | { design?: ExtendedDesignDetail };
      const detail =
        "design" in parsed && parsed.design ? parsed.design : (parsed as ExtendedDesignDetail);
      if (detail?.id) {
        return {
          ...detail,
          screens: detail.screens ?? [],
          rounds: detail.rounds ?? [],
          comments: detail.comments ?? [],
        };
      }
    }
  } catch {
    // fall through to designsRead
  }

  try {
    const detail = (await api().readDesign(id)) as ExtendedDesignDetail;
    return {
      ...detail,
      screens: detail.screens ?? [],
      rounds: detail.rounds ?? [],
      comments: detail.comments ?? [],
    };
  } catch {
    return localOnly ?? null;
  }
}

async function createDesignOnBackend(
  title: string,
  topicId?: string,
): Promise<ExtendedDesignDetail> {
  try {
    const res = await api().raw("POST", "/api/v1/designs", {
      title,
      ...(topicId ? { topicId } : {}),
    });
    if (res.status >= 200 && res.status < 300 && res.body) {
      const parsed = JSON.parse(res.body) as
        | ExtendedDesignDetail
        | { design?: ExtendedDesignDetail };
      const created =
        "design" in parsed && parsed.design ? parsed.design : (parsed as ExtendedDesignDetail);
      if (created?.id) {
        return {
          ...created,
          screens: created.screens ?? [],
          rounds: created.rounds ?? [],
          comments: created.comments ?? [],
        };
      }
    }
  } catch {
    // fall through to designsCreate RPC / MCP
  }

  try {
    const created = await api().designs<ExtendedDesignDetail>("designsCreate", {
      title,
      ...(topicId ? { topicId } : {}),
    });
    if (created?.id) {
      return {
        ...created,
        screens: created.screens ?? [],
        rounds: created.rounds ?? [],
        comments: created.comments ?? [],
      };
    }
  } catch {
    // fall back to local whiteboard in demo mode / older fkd
  }

  const now = new Date().toISOString();
  const id = `dsn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
  const local: ExtendedDesignDetail = {
    id,
    title,
    status: "active",
    rev: "drev_local_1",
    updatedAt: now,
    rounds: [],
    screens: [],
    comments: [],
    openCommentCount: 0,
    draftCommentCount: 0,
    screenCount: 0,
    elementCount: 0,
    board: { version: 1, updatedAt: now, elements: [] },
  };
  saveLocalDesign(local);
  return local;
}

export function DesignTab({ tab, active }: TabProps) {
  const [designs, setDesigns] = useState<ExtendedDesignSummary[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const [creating, setCreating] = useState(false);

  const [activeDesignId, setActiveDesignId] = useState<string | null>(tab.ref || null);
  const [design, setDesign] = useState<ExtendedDesignDetail | null>(null);

  // Whiteboard state
  const [history, setHistory] = useState<HistoryState<WhiteboardElement[]>>(() =>
    createHistory([]),
  );
  const [tool, setTool] = useState<WhiteboardTool>("select");
  const [interactMode, setInteractMode] = useState(false);
  const [spaceDown, setSpaceDown] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [dropActive, setDropActive] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [strokeColor, setStrokeColor] = useState<string>("ink");
  const [strokeWidth, setStrokeWidth] = useState<StrokeWidth>(2);
  const [textSize, setTextSize] = useState<number>(16);
  const [saveState, setSaveState] = useState<SaveState>("saved");

  // HTML screens & revisions state
  const [screenHtmlMap, setScreenHtmlMap] = useState<Record<string, string>>({});
  const [revisionsByScreen, setRevisionsByScreen] = useState<Record<string, DesignRevision[]>>({});
  const [selectedRevSha, setSelectedRevSha] = useState<Record<string, string>>({});
  const [revMenuScreen, setRevMenuScreen] = useState<string | null>(null);

  // Pin/region review comments state
  const [pendingPin, setPendingPin] = useState<{
    screenId: string;
    anchor?: { x: number; y: number };
    region?: { x1: number; y1: number; x2: number; y2: number };
  } | null>(null);
  const [pinBody, setPinBody] = useState("");
  const [regionDrag, setRegionDrag] = useState<{
    screenId: string;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
  } | null>(null);

  // Refs
  const stageRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const wbWorldRef = useRef<HTMLDivElement>(null);
  const zoomLabelRef = useRef<HTMLSpanElement>(null);
  const frameRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const boxRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const iframeRefs = useRef<Map<string, HTMLIFrameElement>>(new Map());

  const vpRef = useRef<ViewportTransform>({ x: 36, y: 28, z: 0.78 });
  const rafApplyRef = useRef<number | null>(null);
  const lastAppliedZRef = useRef<number>(0.78);
  const panOrigin = useRef<{ px: number; py: number; vx: number; vy: number } | null>(null);

  const loadedDesignIdRef = useRef<string | null>(null);
  const designRef = useRef<ExtendedDesignDetail | null>(null);
  designRef.current = design;
  const elementsRef = useRef<WhiteboardElement[]>(history.present);
  elementsRef.current = history.present;
  const isInteractingRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingLocalSaveRef = useRef(false);
  const designLoadGenRef = useRef(0);
  const screenReqSeqRef = useRef(0);
  const latestScreenReqRef = useRef<Map<string, { gen: number; key: string }>>(new Map());

  const artifactsRev = useStore(data, (s) => s.artifactsRev);
  const drafts = useStore(ui, (s) => s.drafts);

  const elements = history.present;
  const pinMode = tool === "comment";

  const selectTool = useCallback((next: WhiteboardTool) => {
    setTool(next);
    if (next !== "select") {
      setSelectedId(null);
      setEditingId(null);
    }
  }, []);

  // Sync external tab.ref changes (e.g. opening a specific design from chat or command palette)
  useEffect(() => {
    const refId = tab.ref?.trim() || null;
    if (refId && refId !== activeDesignId) {
      setActiveDesignId(refId);
    }
  }, [tab.ref, activeDesignId]);

  const designDrafts = useMemo(
    () =>
      design ? drafts.filter((d) => d.artifactKind === "design" && d.artifactId === design.id) : [],
    [drafts, design],
  );

  const commentsByScreen = useMemo(() => {
    const map = new Map<string, DesignComment[]>();
    for (const c of design?.comments ?? []) {
      const list = map.get(c.screenId);
      if (list) list.push(c);
      else map.set(c.screenId, [c]);
    }
    return map;
  }, [design?.comments]);

  const draftsByScreen = useMemo(() => {
    const map = new Map<string, ReviewNote[]>();
    for (const d of designDrafts) {
      if (!d.screenId) continue;
      const list = map.get(d.screenId);
      if (list) list.push(d);
      else map.set(d.screenId, [d]);
    }
    return map;
  }, [designDrafts]);

  // Retina 2x DPR safe: pan translates screens world; whiteboard uses synchronized translate+scale.
  const flushViewportDom = useCallback(() => {
    rafApplyRef.current = null;
    const { x, y, z } = vpRef.current;
    const world = worldRef.current;
    if (world) world.style.transform = `translate(${x}px, ${y}px)`;
    const wbWorld = wbWorldRef.current;
    if (wbWorld) {
      wbWorld.style.transform = `translate(${x}px, ${y}px) scale(${z})`;
      wbWorld.style.setProperty("--wb-zoom", String(z));
    }
    if (zoomLabelRef.current) zoomLabelRef.current.textContent = `${Math.round(z * 100)}%`;

    const zChanged = Math.abs(z - lastAppliedZRef.current) > 0.0001;
    if (zChanged) {
      lastAppliedZRef.current = z;
      const screens = designRef.current?.screens ?? [];
      const positions = computeDesignScreenPositions(screens);
      for (const screen of screens) {
        const pos = positions.get(screen.id) ?? {
          x: DESIGN_LAYOUT_ORIGIN_X,
          y: DESIGN_LAYOUT_ORIGIN_Y,
        };
        const w = Math.round(screen.viewport.width * z);
        const h = Math.round(screen.viewport.height * z);
        const frameEl = frameRefs.current.get(screen.id);
        if (frameEl) {
          frameEl.style.left = `${Math.round(pos.x * z)}px`;
          frameEl.style.top = `${Math.round(pos.y * z)}px`;
          frameEl.style.width = `${w}px`;
        }
        const boxEl = boxRefs.current.get(screen.id);
        if (boxEl) {
          boxEl.style.width = `${w}px`;
          boxEl.style.height = `${h}px`;
        }
        const iframeEl = iframeRefs.current.get(screen.id);
        if (iframeEl) {
          iframeEl.style.transform = `scale(${z})`;
        }
      }
    }
  }, []);

  const scheduleViewportDom = useCallback(() => {
    if (rafApplyRef.current === null) {
      rafApplyRef.current = requestAnimationFrame(flushViewportDom);
    }
  }, [flushViewportDom]);

  useEffect(() => {
    return () => {
      if (rafApplyRef.current !== null) cancelAnimationFrame(rafApplyRef.current);
      if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
    };
  }, []);

  // ----- Board auto-save (debounced 600ms, graceful 404 fallback) -----------

  const persistBoardNow = useCallback(
    async (designId: string, nextElements: WhiteboardElement[]) => {
      const board = serializeBoard(nextElements, "human");
      setLocalBoard(designId, board);
      setDesigns((list) =>
        list.map((d) =>
          d.id === designId
            ? {
                ...d,
                elementCount: board.elements.length,
                board,
                updatedAt: board.updatedAt,
              }
            : d,
        ),
      );
      try {
        const res = await api().raw("POST", "/api/v1/designs/board", {
          designId,
          elements: board.elements,
        });
        if (res.status === 404 || (res.status >= 200 && res.status < 300)) {
          pendingLocalSaveRef.current = false;
          setSaveState("saved");
          return;
        }
        pendingLocalSaveRef.current = false;
        setSaveState("error");
      } catch {
        // Demo/offline fallback: keep saved locally without throwing noisy errors.
        pendingLocalSaveRef.current = false;
        setSaveState("saved");
      }
    },
    [],
  );

  const scheduleBoardSave = useCallback(
    (nextElements: WhiteboardElement[]) => {
      const curId = loadedDesignIdRef.current;
      if (!curId) return;
      const board = serializeBoard(nextElements, "human");
      setLocalBoard(curId, board);
      pendingLocalSaveRef.current = true;
      setSaveState("saving");
      if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        void persistBoardNow(curId, elementsRef.current);
      }, 600);
    },
    [persistBoardNow],
  );

  const commitElements = useCallback(
    (next: WhiteboardElement[]) => {
      setHistory((h) => pushHistory(h, next));
      scheduleBoardSave(next);
    },
    [scheduleBoardSave],
  );

  const liveUpdateElements = useCallback((next: WhiteboardElement[]) => {
    setHistory((h) => ({ ...h, present: next }));
  }, []);

  const handleUndo = useCallback(() => {
    setHistory((h) => {
      if (!canUndo(h)) return h;
      const undone = undoHistory(h);
      scheduleBoardSave(undone.present);
      return undone;
    });
    setEditingId(null);
  }, [scheduleBoardSave]);

  const handleRedo = useCallback(() => {
    setHistory((h) => {
      if (!canRedo(h)) return h;
      const redone = redoHistory(h);
      scheduleBoardSave(redone.present);
      return redone;
    });
    setEditingId(null);
  }, [scheduleBoardSave]);

  // ----- Fetching screens, designs, and live agent updates ------------------

  const fetchScreenHtml = useCallback(
    async (designId: string, screenId: string, revSha?: string, expectedDesignGen?: number) => {
      const designGen = expectedDesignGen ?? designLoadGenRef.current;
      const fetchGen = ++screenReqSeqRef.current;
      const reqKey = `${designId}:${screenId}:${revSha ?? "latest"}`;
      latestScreenReqRef.current.set(screenId, { gen: fetchGen, key: reqKey });

      const isCurrent = () => {
        const latest = latestScreenReqRef.current.get(screenId);
        return (
          designGen === designLoadGenRef.current &&
          loadedDesignIdRef.current === designId &&
          latest?.gen === fetchGen &&
          latest?.key === reqKey
        );
      };

      try {
        const html = await api().screenHtml(designId, screenId, revSha);
        if (!isCurrent()) return;
        setScreenHtmlMap((m) => ({ ...m, [reqKey]: html }));
      } catch {
        if (!isCurrent()) return;
        setScreenHtmlMap((m) => ({
          ...m,
          [reqKey]:
            '<!doctype html><body style="margin:0;display:grid;place-items:center;height:100vh;background:canvas;color:graytext;font:13px system-ui">Screen unavailable</body>',
        }));
      }
    },
    [],
  );

  const loadDesign = useCallback(
    async (id: string, isRefresh = false) => {
      const designGen = isRefresh ? designLoadGenRef.current : ++designLoadGenRef.current;
      const detail = await (isRefresh
        ? fetchDesignDetail(id).catch(() => null)
        : attempt("Load design failed", () => fetchDesignDetail(id)));
      if (!detail || designGen !== designLoadGenRef.current) return;

      const switchingDesign = loadedDesignIdRef.current !== detail.id;
      loadedDesignIdRef.current = detail.id;
      setDesign(detail);
      retitleTab(tab.id, detail.title, detail.id);

      // Hydrate or merge whiteboard elements cleanly
      const remoteBoard = parseBoard(detail.board);
      const localBoard = getLocalBoard(detail.id);
      if (switchingDesign) {
        latestScreenReqRef.current.clear();
        setSelectedRevSha({});
        setRevisionsByScreen({});
        setScreenHtmlMap({});
        setSelectedId(null);
        setEditingId(null);
        setPendingPin(null);
        setSaveState("saved");
        pendingLocalSaveRef.current = false;
        const initialElements = remoteBoard?.elements ?? localBoard?.elements ?? [];
        setHistory(createHistory(initialElements));
      } else if (remoteBoard && !isInteractingRef.current && !pendingLocalSaveRef.current) {
        const remoteSig = elementsSignature(remoteBoard.elements);
        const localSig = elementsSignature(elementsRef.current);
        if (remoteSig !== localSig) {
          setLocalBoard(detail.id, remoteBoard);
          setHistory((h) => ({ ...h, present: remoteBoard.elements }));
        }
      }

      if (detail.screens.length > 0) {
        await Promise.all(
          detail.screens.map((s) => fetchScreenHtml(detail.id, s.id, undefined, designGen)),
        );
        if (switchingDesign) {
          void api()
            .designRevisions(detail.id)
            .then((revs) => {
              if (
                designGen !== designLoadGenRef.current ||
                loadedDesignIdRef.current !== detail.id
              ) {
                return;
              }
              const grouped: Record<string, DesignRevision[]> = {};
              for (const r of revs) {
                const key = r.screenId ?? "__all__";
                grouped[key] = [...(grouped[key] ?? []), r];
              }
              setRevisionsByScreen(grouped);
            })
            .catch(() => undefined);
        }
      }
    },
    [tab.id, fetchScreenHtml],
  );

  // Refresh design collection list (and open design on remote agent updates)
  useEffect(() => {
    let cancelled = false;
    void artifactsRev;
    (async () => {
      const list = await fetchDesignsList();
      if (cancelled) return;
      setDesigns(list);
      setCachedDesigns(list);
      setLoadingList(false);
      if (activeDesignId) {
        const isRefresh = loadedDesignIdRef.current === activeDesignId;
        await loadDesign(activeDesignId, isRefresh);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [artifactsRev, activeDesignId, loadDesign]);

  const openDesignFromCollection = useCallback(
    (item: ExtendedDesignSummary) => {
      setActiveDesignId(item.id);
      retitleTab(tab.id, item.title, item.id);
    },
    [tab.id],
  );

  const returnToCollection = useCallback(() => {
    if (saveTimerRef.current !== null && loadedDesignIdRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      void persistBoardNow(loadedDesignIdRef.current, elementsRef.current);
    }
    loadedDesignIdRef.current = null;
    setActiveDesignId(null);
    setDesign(null);
    setSelectedId(null);
    setEditingId(null);
    setPendingPin(null);
    retitleTab(tab.id, "Designs", "");
    void fetchDesignsList().then((list) => {
      setDesigns(list);
      setCachedDesigns(list);
    });
  }, [tab.id, persistBoardNow]);

  const topics = useStore(data, (s) => s.topics);
  const topicFiltersKey = useStore(ui, (s) => effectiveTopicFilters(s).join("\0"));
  const topicFilters = useMemo(
    () => (topicFiltersKey ? topicFiltersKey.split("\0") : []),
    [topicFiltersKey],
  );
  const [showAllForTopic, setShowAllForTopic] = useState<string | null>(null);
  const showAllScope = Boolean(topicFiltersKey && showAllForTopic === topicFiltersKey);

  const scopeLabel = useMemo(
    () => formatTopicFiltersLabel(topicFilters, topics),
    [topicFilters, topics],
  );
  const topicByDesignId = useMemo(() => buildTopicByDesignId(topics, designs), [topics, designs]);

  const handleCreateNewDesign = useCallback(
    async (customTitle?: string) => {
      if (creating) return;
      setCreating(true);
      try {
        const baseName = customTitle?.trim() || "Untitled Whiteboard";
        const existingTitles = new Set(designs.map((d) => d.title.toLowerCase()));
        let title = baseName;
        let suffix = 2;
        while (existingTitles.has(title.toLowerCase())) {
          title = `${baseName} ${suffix}`;
          suffix += 1;
        }
        const targetTopicId =
          !showAllScope && topicFilters.length === 1 ? topicFilters[0] : undefined;
        const created = await createDesignOnBackend(title, targetTopicId);
        setDesigns((prev) => [
          {
            ...created,
            screenCount: created.screens.length,
            elementCount: created.board?.elements.length ?? 0,
          },
          ...prev.filter((d) => d.id !== created.id),
        ]);
        setSearchQuery("");
        setActiveDesignId(created.id);
        retitleTab(tab.id, created.title, created.id);
      } finally {
        setCreating(false);
      }
    },
    [creating, designs, tab.id, showAllScope, topicFilters],
  );

  // ----- Viewport Fit / Zoom / Pan -----------------------------------------

  const fitCanvas = useCallback(() => {
    const stage = stageRef.current;
    const cur = designRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;

    const screenPositions = computeDesignScreenPositions(cur?.screens ?? []);
    for (const s of cur?.screens ?? []) {
      const pos = screenPositions.get(s.id) ?? {
        x: DESIGN_LAYOUT_ORIGIN_X,
        y: DESIGN_LAYOUT_ORIGIN_Y,
      };
      minX = Math.min(minX, pos.x);
      minY = Math.min(minY, pos.y);
      maxX = Math.max(maxX, pos.x + s.viewport.width);
      maxY = Math.max(maxY, pos.y + s.viewport.height + DESIGN_SCREEN_HEADER_HEIGHT);
    }

    const boardBounds = getBoardBounds(elementsRef.current);
    if (boardBounds) {
      minX = Math.min(minX, boardBounds.x);
      minY = Math.min(minY, boardBounds.y);
      maxX = Math.max(maxX, boardBounds.x + boardBounds.w);
      maxY = Math.max(maxY, boardBounds.y + boardBounds.h);
    }

    if (!Number.isFinite(minX)) {
      vpRef.current = { x: 48, y: 40, z: 1 };
      lastAppliedZRef.current = -1;
      flushViewportDom();
      return;
    }

    const pad = 52;
    const w = Math.max(1, maxX - minX);
    const h = Math.max(1, maxY - minY);
    const z = Math.min(
      1,
      Math.max(MIN_Z, Math.min((rect.width - pad * 2) / w, (rect.height - pad * 2) / h)),
    );
    const x = (rect.width - w * z) / 2 - minX * z;
    const y = (rect.height - h * z) / 2 - minY * z;
    vpRef.current = { x, y, z };
    lastAppliedZRef.current = -1;
    flushViewportDom();
  }, [flushViewportDom]);

  const designIdForFit = design?.id ?? null;
  useEffect(() => {
    if (designIdForFit) {
      const raf = requestAnimationFrame(() => fitCanvas());
      return () => cancelAnimationFrame(raf);
    }
  }, [designIdForFit, fitCanvas]);

  const zoomAt = useCallback(
    (factor: number, clientX?: number, clientY?: number) => {
      const stage = stageRef.current;
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      const cx = clientX !== undefined ? clientX - rect.left : rect.width / 2;
      const cy = clientY !== undefined ? clientY - rect.top : rect.height / 2;
      const prev = vpRef.current;
      const nextZ = Math.min(MAX_Z, Math.max(MIN_Z, prev.z * factor));
      const scale = nextZ / prev.z;
      vpRef.current = {
        z: nextZ,
        x: cx - (cx - prev.x) * scale,
        y: cy - (cy - prev.y) * scale,
      };
      scheduleViewportDom();
    },
    [scheduleViewportDom],
  );

  // Trackpad two-finger pan + pinch/Cmd+wheel zoom
  useEffect(() => {
    if (!activeDesignId) return;
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-e.deltaY * 0.0045);
        zoomAt(factor, e.clientX, e.clientY);
      } else {
        const prev = vpRef.current;
        vpRef.current = {
          ...prev,
          x: prev.x - e.deltaX,
          y: prev.y - e.deltaY,
        };
        scheduleViewportDom();
      }
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [activeDesignId, zoomAt, scheduleViewportDom]);

  // ----- Image insertion (Paste Cmd+V, Drag-and-Drop, File Picker) ----------

  const insertImageFiles = useCallback(
    async (files: File[], worldPos?: { x: number; y: number }) => {
      const imageFiles = files.filter((f) => f.type.startsWith("image/"));
      if (imageFiles.length === 0) return;

      const stage = stageRef.current;
      const vp = vpRef.current;
      const centerWorld =
        worldPos ??
        (stage
          ? {
              x: (stage.clientWidth / 2 - vp.x) / vp.z,
              y: (stage.clientHeight / 2 - vp.y) / vp.z,
            }
          : { x: 240, y: 180 });

      for (let idx = 0; idx < imageFiles.length; idx += 1) {
        const file = imageFiles[idx];
        if (!file) continue;

        const objectUrl = URL.createObjectURL(file);
        const nat = await measureImageUrl(objectUrl);
        const fitted = fitImageDimensions(nat.w, nat.h);
        const offset = idx * 24;
        const created = createImageElement({
          x: centerWorld.x - fitted.w / 2 + offset,
          y: centerWorld.y - fitted.h / 2 + offset,
          w: fitted.w,
          h: fitted.h,
          src: objectUrl,
          z: nextZ(elementsRef.current),
        });

        // 0ms optimistic render on canvas
        commitElements([...elementsRef.current, created]);
        setSelectedId(created.id);
        setTool("select");

        // Upload to fkd blob store (or gracefully compress to data URL in demo/fallback)
        void (async () => {
          try {
            if (!isDemo()) {
              const bytes = new Uint8Array(await file.arrayBuffer());
              const uploaded = await api().uploadBlob(
                bytesToBase64(bytes),
                file.name || "pasted-image.png",
                file.type || "image/png",
              );
              const blobUrl = `${api().baseUrl}/api/v1/blobs/${encodeURIComponent(uploaded.hash)}`;
              rememberBlobPreview(uploaded.hash, objectUrl);
              const updated = elementsRef.current.map((el) =>
                el.id === created.id && el.kind === "image"
                  ? { ...el, blobHash: uploaded.hash, src: blobUrl }
                  : el,
              );
              setHistory((h) => ({ ...h, present: updated }));
              scheduleBoardSave(updated);
              return;
            }
          } catch {
            // fall through to compressed data URL fallback
          }

          try {
            const { dataUrl } = await blobToCompressedDataUrl(file);
            URL.revokeObjectURL(objectUrl);
            const updated = elementsRef.current.map((el) =>
              el.id === created.id && el.kind === "image" ? { ...el, src: dataUrl } : el,
            );
            setHistory((h) => ({ ...h, present: updated }));
            scheduleBoardSave(updated);
          } catch {
            // Keep object URL for current session if compression fails
          }
        })();
      }
    },
    [commitElements, scheduleBoardSave],
  );

  // Global paste handler for images when DesignTab canvas is active
  useEffect(() => {
    if (!active || !activeDesignId) return;
    const onPaste = (e: ClipboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        void insertImageFiles(files);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [active, activeDesignId, insertImageFiles]);

  // ----- Keyboard shortcuts (active only when not typing in an input) -------

  useEffect(() => {
    if (!active || !activeDesignId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (editingId || isEditableTarget(e.target)) return;

      const mod = e.metaKey || e.ctrlKey;
      const lower = e.key.toLowerCase();

      if (mod && lower === "z") {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (mod && lower === "y") {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (mod) return;

      if (e.code === "Space") {
        e.preventDefault();
        setSpaceDown(true);
        return;
      }

      if (e.key === "Delete" || e.key === "Backspace") {
        if (selectedId) {
          e.preventDefault();
          commitElements(deleteElements(elementsRef.current, [selectedId]));
          setSelectedId(null);
          setEditingId(null);
        }
        return;
      }

      if (e.key === "Enter" && selectedId && !editingId) {
        const sel = elementsRef.current.find((el) => el.id === selectedId);
        if (sel && sel.kind !== "draw") {
          e.preventDefault();
          setEditingId(selectedId);
        }
        return;
      }

      if (e.key === "Escape") {
        setEditingId(null);
        setSelectedId(null);
        setInteractMode(false);
        setPendingPin(null);
        setRevMenuScreen(null);
        setTool("select");
        return;
      }

      switch (lower) {
        case "v":
          setInteractMode(false);
          selectTool("select");
          break;
        case "h":
          setInteractMode(false);
          selectTool("pan");
          break;
        case "d":
          setInteractMode(false);
          selectTool("draw");
          break;
        case "t":
          setInteractMode(false);
          selectTool("text");
          break;
        case "s":
          setInteractMode(false);
          selectTool("sticky");
          break;
        case "r":
          setInteractMode(false);
          selectTool("rect");
          break;
        case "o":
          setInteractMode(false);
          selectTool("ellipse");
          break;
        case "a":
          setInteractMode(false);
          selectTool("arrow");
          break;
        case "c":
          setInteractMode(false);
          selectTool(tool === "comment" ? "select" : "comment");
          break;
        default:
          break;
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") setSpaceDown(false);
    };
    const onBlur = () => {
      setSpaceDown(false);
      setDragging(false);
      panOrigin.current = null;
      setRegionDrag(null);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [
    active,
    activeDesignId,
    selectedId,
    editingId,
    tool,
    selectTool,
    handleUndo,
    handleRedo,
    commitElements,
  ]);

  // ----- Stage pan & drag-drop handlers -------------------------------------

  const startPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const isMiddle = e.button === 1;
    const canPan = isMiddle || spaceDown || tool === "pan" || tool === "select";
    if (!canPan) return;
    if (pinMode && !spaceDown && !isMiddle) return;
    if (e.button !== 0 && !isMiddle) return;

    if (tool === "select" && !spaceDown && !isMiddle) {
      setSelectedId(null);
      setEditingId(null);
    }

    setDragging(true);
    panOrigin.current = {
      px: e.clientX,
      py: e.clientY,
      vx: vpRef.current.x,
      vy: vpRef.current.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const movePan = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!panOrigin.current) return;
    const dx = e.clientX - panOrigin.current.px;
    const dy = e.clientY - panOrigin.current.py;
    vpRef.current = {
      ...vpRef.current,
      x: panOrigin.current.vx + dx,
      y: panOrigin.current.vy + dy,
    };
    scheduleViewportDom();
  };

  const endPan = () => {
    setDragging(false);
    panOrigin.current = null;
  };

  const handleStageDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    if ([...(e.dataTransfer?.items ?? [])].some((i) => i.kind === "file")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (!dropActive) setDropActive(true);
    }
  };

  const handleStageDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDropActive(false);
  };

  const handleStageDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDropActive(false);
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length === 0) return;
    const stage = stageRef.current;
    if (stage) {
      const rect = stage.getBoundingClientRect();
      const vp = vpRef.current;
      const worldPos = {
        x: (e.clientX - rect.left - vp.x) / vp.z,
        y: (e.clientY - rect.top - vp.y) / vp.z,
      };
      void insertImageFiles(files, worldPos);
    } else {
      void insertImageFiles(files);
    }
  };

  // ----- Pin review comment submit -----------------------------------------

  const submitPin = () => {
    if (!design || !pendingPin || !pinBody.trim()) return;
    const nextPinNum = (design.comments.length ?? 0) + designDrafts.length + 1;
    addDraft({
      artifactKind: "design",
      artifactId: design.id,
      artifactTitle: design.title,
      screenId: pendingPin.screenId,
      pin: nextPinNum,
      ...(pendingPin.anchor ? { anchor: pendingPin.anchor } : {}),
      ...(pendingPin.region ? { region: pendingPin.region } : {}),
      body: pinBody.trim(),
    });
    setPinBody("");
    setPendingPin(null);
    notify("Pinned review note to draft tray");
  };

  // =========================================================================
  // VIEW 1: Design & Whiteboard Collection Page
  // =========================================================================

  const filteredDesigns = useMemo(() => {
    const scoped =
      topicFilters.length > 0 && !showAllScope
        ? filterDesignsByTopicScope(designs, topicFilters, topics)
        : designs;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return scoped;
    return scoped.filter(
      (d) =>
        d.title.toLowerCase().includes(q) ||
        d.id.toLowerCase().includes(q) ||
        d.screens?.some((s) => s.title.toLowerCase().includes(q)),
    );
  }, [designs, searchQuery, topicFilters, showAllScope, topics]);

  const screenPositions = useMemo(
    () => computeDesignScreenPositions(design?.screens ?? []),
    [design?.screens],
  );

  if (!activeDesignId) {
    return (
      <div className="flex h-full min-h-0 flex-1 items-center justify-center bg-background p-6">
        <Stack gap="sm" align="center" className="max-w-sm text-center">
          <Layers className="size-6 text-subtle-foreground" strokeWidth={1.5} />
          <Text variant="heading" tone="heading">
            Browse designs in Library
          </Text>
          <Text variant="secondary" tone="muted">
            Pages and Designs now live together in the unified Library view.
          </Text>
          <Stack gap="xs" className="mt-2 flex-row items-center">
            <ActionButton variant="secondary" onClick={() => setMainSurface("library")}>
              Open Library
            </ActionButton>
            <ActionButton
              variant="primary"
              disabled={creating}
              onClick={() => void handleCreateNewDesign()}
            >
              <Plus className="size-3.5" />
              <span>New Design</span>
            </ActionButton>
          </Stack>
        </Stack>
      </div>
    );
  }

  // =========================================================================
  // VIEW 2: Open Design + Collaborative Infinite Whiteboard Canvas
  // =========================================================================

  const shieldActive = !interactMode || spaceDown || dragging || tool !== "select";
  const initZ = vpRef.current.z;
  const screenCount = design?.screens.length ?? 0;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Slim top workbench bar with back breadcrumb, title switcher, and save state */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border-seam/70 bg-background px-2.5 select-none">
        <div className="flex min-w-0 items-center gap-1.5">
          <Button
            variant="ghost"
            size="xs"
            onClick={returnToCollection}
            className="gap-1 px-1.5 text-muted-foreground hover:text-foreground"
            title="Back to Designs & Whiteboards"
          >
            <ArrowLeft className="size-3.5" />
            <span>Designs</span>
          </Button>

          <span className="text-border-hairline">/</span>

          <select
            className="h-6 max-w-52 cursor-pointer truncate rounded-md border border-transparent bg-transparent px-1.5 text-xs font-medium text-foreground transition-colors hover:border-border-seam hover:bg-surface-raised focus:border-input focus:outline-none"
            aria-label="Select design study"
            value={design?.id ?? activeDesignId}
            onChange={(e) => {
              const nextId = e.target.value;
              const match = designs.find((d) => d.id === nextId);
              setActiveDesignId(nextId);
              if (match) retitleTab(tab.id, match.title, match.id);
            }}
          >
            {designs.map((d) => (
              <option key={d.id} value={d.id} className="bg-popover text-popover-foreground">
                {d.title}
              </option>
            ))}
          </select>

          {design && (
            <TopicTagControl
              kind="design"
              assetId={design.id}
              currentTopic={topicByDesignId.get(design.id) ?? null}
            />
          )}

          {design && (
            <span className="hidden truncate font-mono text-[11px] tabular-nums text-subtle-foreground sm:inline">
              {screenCount > 0 ? `${screenCount} ${screenCount === 1 ? "screen" : "screens"}` : ""}
              {screenCount > 0 && elements.length > 0 ? " · " : ""}
              {elements.length > 0
                ? `${elements.length} ${elements.length === 1 ? "item" : "items"}`
                : screenCount === 0
                  ? "Empty canvas"
                  : ""}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span
            data-wb-save-state={saveState}
            className={cn(
              "inline-flex items-center gap-1 font-mono text-[11px]",
              saveState === "error" ? "text-destructive-text" : "text-subtle-foreground",
            )}
          >
            {saveState === "saving" ? (
              <>
                <Loader2 className="size-3 animate-spin" />
                <span>Saving…</span>
              </>
            ) : saveState === "error" ? (
              <button
                type="button"
                className="cursor-pointer underline"
                onClick={() => {
                  if (design) void persistBoardNow(design.id, elementsRef.current);
                }}
              >
                Retry save
              </button>
            ) : (
              <>
                <Check className="size-3 text-success-foreground" />
                <span>Saved</span>
              </>
            )}
          </span>
        </div>
      </div>

      {/* Infinite Dot-Grid Stage */}
      <div
        ref={stageRef}
        role="application"
        aria-label="Design and whiteboard canvas"
        data-design-id={design?.id ?? ""}
        className={cn(
          "pf-design-grid relative min-h-0 flex-1 overflow-hidden select-none",
          dragging
            ? "cursor-grabbing"
            : spaceDown || tool === "pan"
              ? "cursor-grab"
              : pinMode
                ? "cursor-crosshair"
                : "cursor-default",
        )}
        onPointerDown={startPan}
        onPointerMove={movePan}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onDragOver={handleStageDragOver}
        onDragLeave={handleStageDragLeave}
        onDrop={handleStageDrop}
      >
        {/* Layer 1: Live HTML Design Screens */}
        <div
          ref={worldRef}
          className="absolute top-0 left-0 origin-top-left"
          style={{ transform: `translate(${vpRef.current.x}px, ${vpRef.current.y}px)` }}
        >
          {(design?.screens ?? []).map((screen) => {
            const pos = screenPositions.get(screen.id) ?? {
              x: DESIGN_LAYOUT_ORIGIN_X,
              y: DESIGN_LAYOUT_ORIGIN_Y,
            };
            const baseX = pos.x;
            const baseY = pos.y;
            const scaledW = Math.round(screen.viewport.width * initZ);
            const scaledH = Math.round(screen.viewport.height * initZ);
            const screenOpenComments = commentsByScreen.get(screen.id) ?? [];
            const screenDrafts = draftsByScreen.get(screen.id) ?? [];
            const screenRevs = revisionsByScreen[screen.id] ?? revisionsByScreen.__all__ ?? [];
            const activeSha = selectedRevSha[screen.id];
            const htmlKey = design ? `${design.id}:${screen.id}:${activeSha ?? "latest"}` : "";
            const html = htmlKey ? (screenHtmlMap[htmlKey] ?? "") : "";

            return (
              <div
                key={screen.id}
                ref={(el) => {
                  if (el) frameRefs.current.set(screen.id, el);
                  else frameRefs.current.delete(screen.id);
                }}
                className="absolute flex flex-col gap-1.5"
                style={{
                  left: Math.round(baseX * initZ),
                  top: Math.round(baseY * initZ),
                  width: scaledW,
                }}
              >
                <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
                  <div className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden">
                    <strong className="shrink-0 font-medium text-foreground">{screen.title}</strong>
                    {screen.caption && (
                      <span className="truncate text-[11px] text-subtle-foreground">
                        {screen.caption}
                      </span>
                    )}
                  </div>
                  {(screenRevs.length > 0 || screen.version > 1) && (
                    <div className="relative shrink-0">
                      <button
                        type="button"
                        className="h-5 cursor-pointer rounded border border-border bg-surface-raised-solid px-1.5 font-mono text-[11px] text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={() =>
                          setRevMenuScreen((cur) => (cur === screen.id ? null : screen.id))
                        }
                        title="Switch screen revision"
                      >
                        {activeSha ? activeSha.slice(0, 7) : `v${screen.version}`}
                      </button>
                      {revMenuScreen === screen.id && (
                        <div
                          className="absolute top-[calc(100%+4px)] right-0 z-40 w-48 rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-lg"
                          onPointerDown={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className={cn(
                              "flex w-full cursor-pointer items-center rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-state-hover",
                              !activeSha && "bg-state-active font-medium",
                            )}
                            onClick={() => {
                              setSelectedRevSha((m) => {
                                const next = { ...m };
                                delete next[screen.id];
                                return next;
                              });
                              setRevMenuScreen(null);
                              if (design) void fetchScreenHtml(design.id, screen.id);
                            }}
                          >
                            Latest (v{screen.version})
                          </button>
                          {screenRevs.map((rev) => (
                            <button
                              key={rev.sha}
                              type="button"
                              className={cn(
                                "flex w-full cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs transition-colors hover:bg-state-hover",
                                activeSha === rev.sha && "bg-state-active font-medium",
                              )}
                              onClick={() => {
                                setSelectedRevSha((m) => ({ ...m, [screen.id]: rev.sha }));
                                setRevMenuScreen(null);
                                if (design) void fetchScreenHtml(design.id, screen.id, rev.sha);
                              }}
                            >
                              <code className="shrink-0 font-mono text-[10.5px] text-timeline-accent">
                                {rev.sha.slice(0, 7)}
                              </code>
                              <span className="truncate">{rev.message}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div
                  ref={(el) => {
                    if (el) boxRefs.current.set(screen.id, el);
                    else boxRefs.current.delete(screen.id);
                  }}
                  className="relative overflow-hidden rounded-lg border border-border bg-background shadow-md"
                  style={{ width: scaledW, height: scaledH }}
                >
                  {html ? (
                    <iframe
                      key={`${screen.id}:${activeSha ?? "latest"}`}
                      ref={(el) => {
                        if (el) iframeRefs.current.set(screen.id, el);
                        else iframeRefs.current.delete(screen.id);
                      }}
                      title={screen.title}
                      sandbox="allow-scripts allow-forms"
                      srcDoc={wrapSandboxedHtmlEmbed(html, { title: screen.title })}
                      className="block origin-top-left border-0"
                      style={{
                        width: screen.viewport.width,
                        height: screen.viewport.height,
                        transform: `scale(${vpRef.current.z})`,
                      }}
                    />
                  ) : null}

                  {shieldActive && (
                    <div
                      role="application"
                      aria-label={`Canvas interaction shield for ${screen.title}`}
                      className="absolute inset-0 z-10 bg-transparent"
                      onDoubleClick={() => {
                        if (!pinMode && tool === "select") setInteractMode(true);
                      }}
                      onPointerDown={(e) => {
                        if (!pinMode || spaceDown) return;
                        e.stopPropagation();
                        const box = e.currentTarget.getBoundingClientRect();
                        const rx = (e.clientX - box.left) / box.width;
                        const ry = (e.clientY - box.top) / box.height;
                        setRegionDrag({ screenId: screen.id, x1: rx, y1: ry, x2: rx, y2: ry });
                      }}
                      onPointerMove={(e) => {
                        if (!regionDrag || regionDrag.screenId !== screen.id) return;
                        const box = e.currentTarget.getBoundingClientRect();
                        const rx = Math.max(0, Math.min(1, (e.clientX - box.left) / box.width));
                        const ry = Math.max(0, Math.min(1, (e.clientY - box.top) / box.height));
                        setRegionDrag((r) => (r ? { ...r, x2: rx, y2: ry } : null));
                      }}
                      onPointerUp={(e) => {
                        if (!regionDrag || regionDrag.screenId !== screen.id) return;
                        e.stopPropagation();
                        const dx = Math.abs(regionDrag.x2 - regionDrag.x1);
                        const dy = Math.abs(regionDrag.y2 - regionDrag.y1);
                        if (dx > 0.03 || dy > 0.03) {
                          setPendingPin({
                            screenId: screen.id,
                            region: {
                              x1: Math.min(regionDrag.x1, regionDrag.x2),
                              y1: Math.min(regionDrag.y1, regionDrag.y2),
                              x2: Math.max(regionDrag.x1, regionDrag.x2),
                              y2: Math.max(regionDrag.y1, regionDrag.y2),
                            },
                          });
                        } else {
                          setPendingPin({
                            screenId: screen.id,
                            anchor: { x: regionDrag.x1, y: regionDrag.y1 },
                          });
                        }
                        setRegionDrag(null);
                      }}
                    />
                  )}

                  {regionDrag && regionDrag.screenId === screen.id && (
                    <div
                      className="pointer-events-none absolute z-20 rounded border border-attention bg-surface-attention"
                      style={{
                        left: `${Math.min(regionDrag.x1, regionDrag.x2) * 100}%`,
                        top: `${Math.min(regionDrag.y1, regionDrag.y2) * 100}%`,
                        width: `${Math.abs(regionDrag.x2 - regionDrag.x1) * 100}%`,
                        height: `${Math.abs(regionDrag.y2 - regionDrag.y1) * 100}%`,
                      }}
                    />
                  )}

                  {screenOpenComments.map((c) => (
                    <div
                      key={c.id}
                      className="absolute z-20 flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-background bg-timeline-accent text-[10px] font-semibold text-white shadow-sm"
                      style={{
                        left: `${(c.anchor?.x ?? c.region?.x1 ?? 0.5) * 100}%`,
                        top: `${(c.anchor?.y ?? c.region?.y1 ?? 0.5) * 100}%`,
                      }}
                      title={c.body}
                    >
                      <span>{c.pin}</span>
                    </div>
                  ))}

                  {screenDrafts.map((d) => (
                    <div key={d.id}>
                      {d.region && (
                        <div
                          className="pointer-events-none absolute z-20 rounded border border-attention bg-surface-attention"
                          style={{
                            left: `${d.region.x1 * 100}%`,
                            top: `${d.region.y1 * 100}%`,
                            width: `${(d.region.x2 - d.region.x1) * 100}%`,
                            height: `${(d.region.y2 - d.region.y1) * 100}%`,
                          }}
                        />
                      )}
                      <div
                        className="absolute z-20 flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-background bg-attention text-[10px] font-semibold text-attention-foreground shadow-sm"
                        style={{
                          left: `${(d.anchor?.x ?? d.region?.x1 ?? 0.5) * 100}%`,
                          top: `${(d.anchor?.y ?? d.region?.y1 ?? 0.5) * 100}%`,
                        }}
                        title={`Draft: ${d.body}`}
                      >
                        <span>{d.pin ?? "•"}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>

        {/* Layer 2: Collaborative Infinite Whiteboard + Floating Bottom Tool Dock */}
        <WhiteboardCanvas
          stageRef={stageRef}
          wbWorldRef={wbWorldRef}
          vpRef={vpRef}
          zoomLabelRef={zoomLabelRef}
          initZoom={initZ}
          baseUrl={api().baseUrl}
          elements={elements}
          tool={tool}
          onToolChange={selectTool}
          spaceDown={spaceDown}
          interactMode={interactMode}
          onInteractModeChange={setInteractMode}
          selectedId={selectedId}
          onSelectId={setSelectedId}
          editingId={editingId}
          onEditingIdChange={setEditingId}
          onCommitElements={commitElements}
          onLiveElements={liveUpdateElements}
          onInteractionChange={(activeNow) => {
            isInteractingRef.current = activeNow;
          }}
          strokeColor={strokeColor}
          onStrokeColorChange={setStrokeColor}
          strokeWidth={strokeWidth}
          onStrokeWidthChange={setStrokeWidth}
          textSize={textSize}
          onTextSizeChange={setTextSize}
          canUndo={canUndo(history)}
          canRedo={canRedo(history)}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onInsertImageFiles={(files, pos) => void insertImageFiles(files, pos)}
          onZoomOut={() => zoomAt(0.84)}
          onZoomIn={() => zoomAt(1.18)}
          onFitCanvas={fitCanvas}
          onResetZoom={() => {
            vpRef.current = { x: 40, y: 32, z: 1 };
            lastAppliedZRef.current = -1;
            flushViewportDom();
          }}
        />

        {/* Drag-and-drop image hint overlay */}
        {dropActive && (
          <div className="pointer-events-none absolute inset-3 z-35 flex items-center justify-center rounded-xl border-2 border-dashed border-timeline-accent bg-popover/75 backdrop-blur-xs">
            <div className="flex items-center gap-2 rounded-lg border border-border bg-popover px-3.5 py-2 text-xs font-medium text-foreground shadow-sm">
              <ImageIcon className="size-4 text-timeline-accent" />
              <span>Drop image to place on canvas</span>
            </div>
          </div>
        )}

        {/* Inline Pin Composer Popover */}
        {pendingPin && (
          <div
            className="absolute top-4 right-4 z-30 w-68 rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-lg"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center justify-between">
              <strong className="text-xs font-medium text-warning-text">
                {pendingPin.region ? "Region review note" : "Pin review note"}
              </strong>
              <Button
                variant="ghost"
                size="icon-sm"
                className="size-5"
                onClick={() => setPendingPin(null)}
              >
                <X className="size-3" />
              </Button>
            </div>
            <textarea
              className="w-full resize-none rounded-md border border-border bg-surface-recessed p-2 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
              rows={3}
              placeholder="Describe the adjustment for this screen…"
              value={pinBody}
              onChange={(e) => setPinBody(e.target.value)}
            />
            <div className="mt-2 flex justify-end gap-1.5">
              <Button variant="ghost" size="xs" onClick={() => setPendingPin(null)}>
                Cancel
              </Button>
              <Button variant="default" size="xs" onClick={submitPin}>
                Add draft
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Quiet miniature canvas thumbnail for Design Collection cards. */
function DesignCardPreview({
  screens,
  screenCount,
  boardElements,
}: {
  screens: readonly {
    id: string;
    round?: number;
    viewport: { width: number; height: number };
    position?: { x: number; y: number };
  }[];
  screenCount: number;
  boardElements: readonly WhiteboardElement[];
}) {
  const screenPositions = useMemo(() => computeDesignScreenPositions(screens), [screens]);

  const combinedBounds = useMemo(() => {
    const wb = getBoardBounds(boardElements);
    let minX = wb ? wb.x : Number.POSITIVE_INFINITY;
    let minY = wb ? wb.y : Number.POSITIVE_INFINITY;
    let maxX = wb ? wb.x + wb.w : Number.NEGATIVE_INFINITY;
    let maxY = wb ? wb.y + wb.h : Number.NEGATIVE_INFINITY;
    for (const s of screens) {
      const pos = screenPositions.get(s.id) ?? {
        x: DESIGN_LAYOUT_ORIGIN_X,
        y: DESIGN_LAYOUT_ORIGIN_Y,
      };
      minX = Math.min(minX, pos.x);
      minY = Math.min(minY, pos.y);
      maxX = Math.max(maxX, pos.x + s.viewport.width);
      maxY = Math.max(maxY, pos.y + s.viewport.height);
    }
    if (!Number.isFinite(minX)) return null;
    return { x: minX, y: minY, w: Math.max(80, maxX - minX), h: Math.max(60, maxY - minY) };
  }, [screens, screenPositions, boardElements]);

  const hasSvgContent = (boardElements.length > 0 || screens.length > 0) && combinedBounds !== null;

  return (
    <div className="pf-design-grid relative flex aspect-[16/10] w-full items-center justify-center overflow-hidden p-4">
      {hasSvgContent && combinedBounds ? (
        <svg
          className="h-full w-full"
          viewBox={`${combinedBounds.x - 24} ${combinedBounds.y - 24} ${combinedBounds.w + 48} ${combinedBounds.h + 48}`}
          preserveAspectRatio="xMidYMid meet"
          aria-hidden="true"
        >
          {screens.slice(0, 8).map((s) => {
            const pos = screenPositions.get(s.id) ?? {
              x: DESIGN_LAYOUT_ORIGIN_X,
              y: DESIGN_LAYOUT_ORIGIN_Y,
            };
            const x = pos.x;
            const y = pos.y;
            const w = s.viewport.width;
            const h = s.viewport.height;
            return (
              <g key={s.id}>
                <rect
                  x={x}
                  y={y}
                  width={w}
                  height={h}
                  rx={14}
                  fill="var(--surface-elevated)"
                  stroke="var(--border)"
                  strokeWidth={6}
                />
                <rect
                  x={x + 28}
                  y={y + 32}
                  width={w * 0.42}
                  height={16}
                  rx={4}
                  fill="var(--subtle-foreground)"
                />
                <rect
                  x={x + 28}
                  y={y + 64}
                  width={w - 56}
                  height={h - 94}
                  rx={8}
                  fill="var(--surface-recessed)"
                />
              </g>
            );
          })}
          {boardElements.slice(0, 24).map((el) => {
            if (el.kind === "draw") {
              return (
                <path
                  key={el.id}
                  d={pointsToSvgPath(el.points)}
                  fill="none"
                  stroke={resolveStrokeColor(el.color)}
                  strokeWidth={Math.max(3, el.width * 1.4)}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              );
            }
            if (el.kind === "arrow") {
              return (
                <line
                  key={el.id}
                  x1={el.x1}
                  y1={el.y1}
                  x2={el.x2}
                  y2={el.y2}
                  stroke={resolveStrokeColor(el.color)}
                  strokeWidth={4}
                  strokeLinecap="round"
                />
              );
            }
            if (el.kind === "shape") {
              const stroke =
                el.shape === "sticky" ? "var(--attention)" : resolveStrokeColor(el.color);
              const fill =
                el.shape === "sticky" ? "var(--surface-attention)" : "var(--surface-raised-solid)";
              if (el.shape === "ellipse") {
                return (
                  <ellipse
                    key={el.id}
                    cx={el.x + el.w / 2}
                    cy={el.y + el.h / 2}
                    rx={el.w / 2}
                    ry={el.h / 2}
                    fill={fill}
                    stroke={stroke}
                    strokeWidth={3}
                  />
                );
              }
              if (el.shape === "diamond") {
                return (
                  <polygon
                    key={el.id}
                    points={`${el.x + el.w / 2},${el.y} ${el.x + el.w},${el.y + el.h / 2} ${el.x + el.w / 2},${el.y + el.h} ${el.x},${el.y + el.h / 2}`}
                    fill={fill}
                    stroke={stroke}
                    strokeWidth={3}
                  />
                );
              }
              return (
                <rect
                  key={el.id}
                  x={el.x}
                  y={el.y}
                  width={el.w}
                  height={el.h}
                  rx={el.shape === "round" ? 12 : 4}
                  fill={fill}
                  stroke={stroke}
                  strokeWidth={3}
                />
              );
            }
            if (el.kind === "image") {
              return (
                <rect
                  key={el.id}
                  x={el.x}
                  y={el.y}
                  width={el.w}
                  height={el.h}
                  rx={4}
                  fill="var(--surface-recessed-solid)"
                  stroke="var(--border)"
                  strokeWidth={3}
                />
              );
            }
            return (
              <rect
                key={el.id}
                x={el.x}
                y={el.y}
                width={el.w}
                height={18}
                rx={3}
                fill="var(--surface-recessed)"
              />
            );
          })}
        </svg>
      ) : screenCount > 0 ? (
        <div className="flex items-center gap-2">
          {["s1", "s2", "s3"].slice(0, Math.min(3, screenCount)).map((slot) => (
            <div
              key={slot}
              className="flex h-16 w-22 flex-col overflow-hidden rounded border border-border bg-background shadow-2xs"
            >
              <div className="flex h-3 items-center gap-1 border-b border-border-seam bg-surface-recessed px-1.5">
                <span className="size-1 rounded-full bg-subtle-foreground/45" />
                <span className="size-1 rounded-full bg-subtle-foreground/45" />
              </div>
              <div className="flex flex-1 flex-col gap-1 p-1.5">
                <div className="h-1.5 w-10 rounded-xs bg-foreground/15" />
                <div className="h-1 w-14 rounded-xs bg-foreground/10" />
                <div className="mt-auto h-4 w-full rounded-xs bg-surface-recessed" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex items-center gap-1.5 rounded-md border border-dashed border-border bg-card/70 px-2.5 py-1.5 text-[11px] text-subtle-foreground">
          <Layers className="size-3.5" strokeWidth={1.6} />
          <span>Blank whiteboard</span>
        </div>
      )}
    </div>
  );
}

export default DesignTab;
