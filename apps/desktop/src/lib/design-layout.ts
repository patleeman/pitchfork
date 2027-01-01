// Pure layout helpers for multi-screen Design boards and proportionally scaled chat embeds.

export interface DesignViewportSize {
  readonly width: number;
  readonly height: number;
}

export interface DesignLayoutScreenInput {
  readonly id: string;
  readonly round?: number;
  readonly viewport: DesignViewportSize;
  readonly position?: { readonly x: number; readonly y: number };
}

export interface ScreenPosition {
  readonly x: number;
  readonly y: number;
}

export const DESIGN_LAYOUT_ORIGIN_X = 40;
export const DESIGN_LAYOUT_ORIGIN_Y = 40;
export const DESIGN_SCREEN_GAP_X = 72;
export const DESIGN_ROUND_GAP_Y = 120;
export const DESIGN_SCREEN_HEADER_HEIGHT = 36;

export const DEFAULT_SCALED_EMBED_MAX_HEIGHT = 480;
export const DEFAULT_NATIVE_EMBED_MAX_HEIGHT = 420;
export const EXPANDED_NATIVE_EMBED_HEIGHT = 680;

function hasValidPosition(
  pos: { readonly x: number; readonly y: number } | undefined,
): pos is ScreenPosition {
  return Boolean(pos && Number.isFinite(pos.x) && Number.isFinite(pos.y));
}

function validDimension(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function hasValidViewport(
  viewport: DesignViewportSize | undefined,
): viewport is DesignViewportSize {
  return Boolean(
    viewport &&
      Number.isFinite(viewport.width) &&
      viewport.width > 0 &&
      Number.isFinite(viewport.height) &&
      viewport.height > 0,
  );
}

/**
 * Computes non-overlapping canvas coordinates for every screen on a Design board.
 *
 * - Screens with an explicit `position` keep their exact `{ x, y }` coordinates.
 * - Screens without an explicit `position` are grouped by `round ?? 1` (ascending),
 *   placed in horizontal rows starting at `y = 40` with `120px` between rows (including
 *   `36px` screen header clearance), and laid left-to-right from `x = 40` with `72px` gaps.
 */
export function computeDesignScreenPositions(
  screens: readonly DesignLayoutScreenInput[],
): Map<string, ScreenPosition> {
  const positions = new Map<string, ScreenPosition>();
  const autoByRound = new Map<number, DesignLayoutScreenInput[]>();

  for (const screen of screens) {
    if (hasValidPosition(screen.position)) {
      positions.set(screen.id, { x: screen.position.x, y: screen.position.y });
      continue;
    }
    const round =
      typeof screen.round === "number" && Number.isFinite(screen.round) ? screen.round : 1;
    const list = autoByRound.get(round);
    if (list) list.push(screen);
    else autoByRound.set(round, [screen]);
  }

  const orderedRounds = [...autoByRound.keys()].sort((a, b) => a - b);
  let rowY = DESIGN_LAYOUT_ORIGIN_Y;

  for (const round of orderedRounds) {
    const rowScreens = autoByRound.get(round);
    if (!rowScreens || rowScreens.length === 0) continue;

    let cursorX = DESIGN_LAYOUT_ORIGIN_X;
    let prevRowBottom = rowY;

    for (const screen of rowScreens) {
      const width = validDimension(screen.viewport.width);
      const height = validDimension(screen.viewport.height);
      positions.set(screen.id, { x: cursorX, y: rowY });
      cursorX += width + DESIGN_SCREEN_GAP_X;
      prevRowBottom = Math.max(prevRowBottom, rowY + height + DESIGN_SCREEN_HEADER_HEIGHT);
    }

    rowY = prevRowBottom + DESIGN_ROUND_GAP_Y;
  }

  return positions;
}

export interface EmbedFrameLayout {
  readonly scale: number;
  readonly scaled: boolean;
  readonly centered: boolean;
  readonly iframeWidth: number | "100%";
  readonly iframeHeight: number;
  readonly wrapperHeight: number;
  readonly scaledWidth: number | null;
}

/**
 * Computes proportional fit scaling for an embedded `::design` preview iframe
 * inside a chat column of `containerWidth` pixels.
 *
 * - Wide screens (`viewport.width > containerWidth`): render iframe at native
 *   `viewport.width x viewport.height` scaled down with `transform: scale(containerWidth / viewport.width)`.
 * - Narrow screens (`viewport.width <= containerWidth`): render centered at `scale = 1`.
 * - Missing viewport metadata or unmeasured container: render `width: 100%` at `scale = 1`.
 */
export function computeEmbedFrameLayout(
  containerWidth: number,
  viewport?: DesignViewportSize,
  requestedHeight?: number,
  expanded = false,
): EmbedFrameLayout {
  const validReqHeight =
    typeof requestedHeight === "number" && Number.isFinite(requestedHeight) && requestedHeight > 0
      ? requestedHeight
      : undefined;

  if (!hasValidViewport(viewport) || !Number.isFinite(containerWidth) || containerWidth <= 0) {
    const height = expanded
      ? Math.max(EXPANDED_NATIVE_EMBED_HEIGHT, validReqHeight ?? 0)
      : (validReqHeight ?? DEFAULT_NATIVE_EMBED_MAX_HEIGHT);
    return {
      scale: 1,
      scaled: false,
      centered: false,
      iframeWidth: "100%",
      iframeHeight: height,
      wrapperHeight: height,
      scaledWidth: null,
    };
  }

  if (viewport.width > containerWidth) {
    const scale = containerWidth / viewport.width;
    const scaledHeight = Math.max(1, Math.round(viewport.height * scale));
    const maxHeight = expanded
      ? Number.POSITIVE_INFINITY
      : (validReqHeight ?? DEFAULT_SCALED_EMBED_MAX_HEIGHT);
    return {
      scale,
      scaled: true,
      centered: false,
      iframeWidth: viewport.width,
      iframeHeight: viewport.height,
      wrapperHeight: Math.min(maxHeight, scaledHeight),
      scaledWidth: Math.max(1, Math.round(viewport.width * scale)),
    };
  }

  const maxHeight = expanded
    ? Math.max(EXPANDED_NATIVE_EMBED_HEIGHT, viewport.height)
    : (validReqHeight ?? DEFAULT_NATIVE_EMBED_MAX_HEIGHT);
  const frameHeight = Math.min(viewport.height, maxHeight);
  return {
    scale: 1,
    scaled: false,
    centered: true,
    iframeWidth: viewport.width,
    iframeHeight: frameHeight,
    wrapperHeight: frameHeight,
    scaledWidth: viewport.width,
  };
}

export interface ModalFrameLayout {
  readonly scale: number;
  readonly iframeWidth: number;
  readonly iframeHeight: number;
  readonly boxWidth: number;
  readonly boxHeight: number;
}

/**
 * Computes the proportional lightbox modal dimensions for inspecting a `::design`
 * screen near 1:1 without leaving chat.
 */
export function computeEmbedModalLayout(
  windowWidth: number,
  windowHeight: number,
  viewport?: DesignViewportSize,
): ModalFrameLayout {
  const availW = Math.max(280, Math.round(windowWidth - 96));
  const availH = Math.max(220, Math.round(windowHeight - 140));

  if (!hasValidViewport(viewport)) {
    return {
      scale: 1,
      iframeWidth: availW,
      iframeHeight: availH,
      boxWidth: availW,
      boxHeight: availH,
    };
  }

  const scale = Math.min(1, availW / viewport.width, availH / viewport.height);
  return {
    scale,
    iframeWidth: viewport.width,
    iframeHeight: viewport.height,
    boxWidth: Math.max(1, Math.round(viewport.width * scale)),
    boxHeight: Math.max(1, Math.round(viewport.height * scale)),
  };
}
