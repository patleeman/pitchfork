// Accessible, zero-dependency click-to-zoom lightbox for rendered Mermaid SVGs.
// Works across Chat, Worker transcripts, and Pages/Files automatically via
// hydrateMermaid without coupling to any React component tree.

import DOMPurify from "dompurify";

export type MermaidThemeMode = "dark" | "light";

/** Reads the active Studio theme polarity from `<html data-mode>`. */
export function getDocumentThemeMode(): MermaidThemeMode {
  if (typeof document === "undefined") return "dark";
  return document.documentElement?.dataset?.mode === "light" ? "light" : "dark";
}

/** Observes `<html data-mode>` changes and invokes `onChange` when polarity flips. */
export function observeDocumentThemeMode(onChange: (mode: MermaidThemeMode) => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const root = document.documentElement;
  if (!root) return () => {};
  let last = getDocumentThemeMode();
  const observer = new MutationObserver(() => {
    const next = getDocumentThemeMode();
    if (next !== last) {
      last = next;
      onChange(next);
    }
  });
  observer.observe(root, { attributes: true, attributeFilter: ["data-mode"] });
  return () => observer.disconnect();
}

/** Safely decodes a URI-encoded `data-mermaid` attribute value. */
export function decodeMermaidSource(raw: string | null | undefined, fallback = ""): string {
  if (!raw) return fallback;
  try {
    return decodeURIComponent(raw);
  } catch {
    return fallback;
  }
}

export const MERMAID_MIN_ZOOM = 0.25;
export const MERMAID_MAX_ZOOM = 5.0;
const MERMAID_ZOOM_STEP = 1.25;

export interface MermaidLightboxOptions {
  readonly svg: string;
  readonly source: string;
  readonly mode: MermaidThemeMode;
  /** Optional owning DOM element; lightbox auto-closes if this element disconnects. */
  readonly triggerElement?: HTMLElement | null;
}

/** Clamps lightbox zoom magnification to the safe interactive range. */
export function clampMermaidZoom(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(MERMAID_MAX_ZOOM, Math.max(MERMAID_MIN_ZOOM, scale));
}

/** Computes a balanced fit-to-stage scale factor from SVG natural dimensions. */
export function computeFitScale(
  svgWidth: number,
  svgHeight: number,
  stageWidth: number,
  stageHeight: number,
  padding = 48,
): number {
  if (
    !Number.isFinite(svgWidth) ||
    !Number.isFinite(svgHeight) ||
    !Number.isFinite(stageWidth) ||
    !Number.isFinite(stageHeight) ||
    svgWidth <= 0 ||
    svgHeight <= 0 ||
    stageWidth <= 0 ||
    stageHeight <= 0
  ) {
    return 1;
  }
  const availW = Math.max(64, stageWidth - padding * 2);
  const availH = Math.max(64, stageHeight - padding * 2);
  const raw = Math.min(availW / svgWidth, availH / svgHeight);
  return clampMermaidZoom(Math.min(raw, 2.5));
}

/**
 * Returns monochrome Studio Dark / Studio Light Mermaid theme settings with
 * WCAG >= 4.5:1 label and connector contrast and zero neon actor defaults.
 */
export function mermaidThemeConfig(mode: MermaidThemeMode) {
  if (mode === "light") {
    return {
      theme: "base" as const,
      themeVariables: {
        fontFamily: '"Inter Variable", Inter, -apple-system, BlinkMacSystemFont, sans-serif',
        fontSize: "14px",
        background: "#fafafa",
        primaryColor: "#f2f3f5",
        primaryTextColor: "#1c1e22",
        primaryBorderColor: "#b5bcc8",
        secondaryColor: "#e9ebef",
        secondaryTextColor: "#1c1e22",
        secondaryBorderColor: "#b5bcc8",
        tertiaryColor: "#f6f7f9",
        tertiaryTextColor: "#1c1e22",
        tertiaryBorderColor: "#cfd4dc",
        mainBkg: "#f2f3f5",
        nodeBkg: "#f2f3f5",
        nodeBorder: "#b5bcc8",
        nodeTextColor: "#1c1e22",
        textColor: "#1c1e22",
        titleColor: "#1c1e22",
        lineColor: "#4a505c",
        defaultLinkColor: "#4a505c",
        clusterBkg: "#f4f5f7",
        clusterBorder: "#cfd4dc",
        edgeLabelBackground: "#fafafa",
        actorBkg: "#f2f3f5",
        actorBorder: "#9aa2b1",
        actorTextColor: "#1c1e22",
        actorLineColor: "#8c93a0",
        signalColor: "#4a505c",
        signalTextColor: "#1c1e22",
        labelBoxBkgColor: "#e9ebef",
        labelBoxBorderColor: "#b5bcc8",
        labelTextColor: "#1c1e22",
        loopTextColor: "#333842",
        noteBkgColor: "#eef0f4",
        noteBorderColor: "#c3c9d3",
        noteTextColor: "#1c1e22",
        activationBkgColor: "#e2e5ea",
        activationBorderColor: "#8c93a0",
        sequenceNumberColor: "#fafafa",
        fillType0: "#f2f3f5",
        fillType1: "#e9ebef",
        fillType2: "#f6f7f9",
        fillType3: "#eceef2",
        classText: "#1c1e22",
        labelColor: "#1c1e22",
        cScale0: "#f2f3f5",
        cScale1: "#e9ebef",
        cScale2: "#f6f7f9",
        cScale3: "#eceef2",
      },
      themeCSS: `
        rect.actor, .actor-top, .actor-bottom { fill: #f2f3f5 !important; stroke: #9aa2b1 !important; stroke-width: 1.25px !important; }
        text.actor, text.actor > tspan { fill: #1c1e22 !important; stroke: none !important; }
        .actor-man line, .actor-man circle { stroke: #1c1e22 !important; }
        .messageLine0, .messageLine1, .flowchart-link { stroke: #4a505c !important; }
        .messageText, .edgeLabel, .edgeLabel span, .nodeLabel, .label { color: #1c1e22 !important; fill: #1c1e22 !important; stroke: none !important; }
        .node rect, .node circle, .node ellipse, .node polygon, .node path { fill: #f2f3f5; stroke: #9aa2b1; }
      `,
    };
  }
  return {
    theme: "base" as const,
    themeVariables: {
      fontFamily: '"Inter Variable", Inter, -apple-system, BlinkMacSystemFont, sans-serif',
      fontSize: "14px",
      background: "#141518",
      primaryColor: "#1f2127",
      primaryTextColor: "#eff1f6",
      primaryBorderColor: "#4b5162",
      secondaryColor: "#262930",
      secondaryTextColor: "#eff1f6",
      secondaryBorderColor: "#4b5162",
      tertiaryColor: "#1a1c21",
      tertiaryTextColor: "#eff1f6",
      tertiaryBorderColor: "#3a3f4b",
      mainBkg: "#1f2127",
      nodeBkg: "#1f2127",
      nodeBorder: "#4b5162",
      nodeTextColor: "#eff1f6",
      textColor: "#eff1f6",
      titleColor: "#f6f8fb",
      lineColor: "#9aa2b1",
      defaultLinkColor: "#9aa2b1",
      clusterBkg: "#181a1f",
      clusterBorder: "#3a3f4b",
      edgeLabelBackground: "#181a1f",
      actorBkg: "#1f2127",
      actorBorder: "#565d70",
      actorTextColor: "#eff1f6",
      actorLineColor: "#636b7f",
      signalColor: "#a5adbc",
      signalTextColor: "#eff1f6",
      labelBoxBkgColor: "#262930",
      labelBoxBorderColor: "#4b5162",
      labelTextColor: "#eff1f6",
      loopTextColor: "#d3d8e2",
      noteBkgColor: "#262930",
      noteBorderColor: "#4b5162",
      noteTextColor: "#eff1f6",
      activationBkgColor: "#2c303b",
      activationBorderColor: "#636b7f",
      sequenceNumberColor: "#141518",
      fillType0: "#1f2127",
      fillType1: "#262930",
      fillType2: "#1a1c21",
      fillType3: "#23262e",
      classText: "#eff1f6",
      labelColor: "#eff1f6",
      cScale0: "#1f2127",
      cScale1: "#262930",
      cScale2: "#1a1c21",
      cScale3: "#23262e",
    },
    themeCSS: `
      rect.actor, .actor-top, .actor-bottom { fill: #1f2127 !important; stroke: #565d70 !important; stroke-width: 1.25px !important; }
      text.actor, text.actor > tspan { fill: #eff1f6 !important; stroke: none !important; }
      .actor-man line, .actor-man circle { stroke: #eff1f6 !important; }
      .messageLine0, .messageLine1, .flowchart-link { stroke: #9aa2b1 !important; }
      .messageText, .edgeLabel, .edgeLabel span, .nodeLabel, .label { color: #eff1f6 !important; fill: #eff1f6 !important; stroke: none !important; }
      .node rect, .node circle, .node ellipse, .node polygon, .node path { fill: #1f2127; stroke: #565d70; }
    `,
  };
}

/** Parses and sanitizes a Mermaid SVG string into a safe DOM fragment without innerHTML assignment. */
export function sanitizeMermaidSvgFragment(svg: string): DocumentFragment | null {
  if (!svg?.includes("<svg")) return null;
  const fragment = DOMPurify.sanitize(svg, {
    USE_PROFILES: { svg: true },
    RETURN_DOM_FRAGMENT: true,
  });
  return fragment?.querySelector("svg") ? fragment : null;
}

export function parseSvgLengthAttr(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.endsWith("%")) return null;
  const value = Number.parseFloat(trimmed);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function measureSvgSize(svgEl: SVGSVGElement): { width: number; height: number } {
  const vb = svgEl.getAttribute("viewBox");
  if (vb) {
    const parts = vb
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length === 4 && (parts[2] ?? 0) > 0 && (parts[3] ?? 0) > 0) {
      return { width: parts[2] as number, height: parts[3] as number };
    }
  }
  const attrW = parseSvgLengthAttr(svgEl.getAttribute("width"));
  const attrH = parseSvgLengthAttr(svgEl.getAttribute("height"));
  if (attrW !== null && attrH !== null) {
    return { width: attrW, height: attrH };
  }
  const rect = svgEl.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    return { width: rect.width, height: rect.height };
  }
  return { width: 800, height: 480 };
}

/** Returns focusable controls inside `root` that are actually visible and interactive. */
export function getVisibleFocusableElements(root: HTMLElement): HTMLElement[] {
  const candidates = [
    ...root.querySelectorAll<HTMLElement>(
      "button:not([disabled]), [tabindex]:not([tabindex='-1'])",
    ),
  ];
  return candidates.filter((el) => {
    if (el.hasAttribute("disabled") || el.hasAttribute("hidden") || el.hasAttribute("inert")) {
      return false;
    }
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (typeof el.closest === "function" && el.closest("[hidden], [inert], [aria-hidden='true']")) {
      return false;
    }
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) {
      return false;
    }
    return true;
  });
}

/**
 * Copies text via Clipboard API when available, falling back to a temporary `<textarea>`
 * and `document.execCommand("copy")` if unavailable or rejected. Always removes the
 * temporary element even if `execCommand` throws.
 */
export async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback below.
    }
  }
  if (typeof document === "undefined" || !document.body) return false;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  try {
    ta.select();
    return Boolean(document.execCommand?.("copy"));
  } catch {
    return false;
  } finally {
    ta.remove();
  }
}

interface LightboxSession {
  readonly overlay: HTMLElement;
  readonly previousFocus: HTMLElement | null;
  readonly previousOverflow: string;
  readonly onKeyDown: (ev: KeyboardEvent) => void;
  readonly onResize: () => void;
  readonly onNavigate: () => void;
  readonly observer: MutationObserver | null;
  copyTimer: number | null;
}

let activeSession: LightboxSession | null = null;

/** Returns whether the Mermaid lightbox dialog is currently mounted. */
export function isMermaidLightboxOpen(): boolean {
  return activeSession !== null;
}

/** Closes the active Mermaid lightbox and restores focus and body scrolling. */
export function closeMermaidLightbox(): void {
  if (!activeSession) return;
  const session = activeSession;
  activeSession = null;
  if (session.copyTimer !== null) {
    window.clearTimeout(session.copyTimer);
  }
  session.observer?.disconnect();
  window.removeEventListener("keydown", session.onKeyDown, true);
  window.removeEventListener("resize", session.onResize);
  window.removeEventListener("pagehide", session.onNavigate);
  window.removeEventListener("popstate", session.onNavigate);
  window.removeEventListener("hashchange", session.onNavigate);
  session.overlay.remove();
  document.body.style.overflow = session.previousOverflow;
  if (session.previousFocus?.isConnected) {
    session.previousFocus.focus();
  }
}

function makeControlButton(
  label: string,
  action: string,
  ariaLabel?: string,
  title?: string,
): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "pf-mermaid-lb-btn";
  btn.dataset.mermaidLb = action;
  btn.textContent = label;
  if (ariaLabel) btn.setAttribute("aria-label", ariaLabel);
  if (title) btn.title = title;
  return btn;
}

/**
 * Opens an accessible, Escape-dismissible zoom/pan lightbox for a sanitized Mermaid SVG
 * with `-` / `%` / `+` / `Fit` controls, wheel/pinch zoom, drag pan, and `Source` / `Copy source`.
 */
export function openMermaidLightbox(options: MermaidLightboxOptions): void {
  if (typeof document === "undefined") return;
  closeMermaidLightbox();

  const fragment = sanitizeMermaidSvgFragment(options.svg);
  if (!fragment) return;

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const previousOverflow = document.body.style.overflow;

  const overlay = document.createElement("div");
  overlay.className = "pf-mermaid-lb-backdrop";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", "Diagram viewer");
  overlay.dataset.mode = options.mode;

  const toolbar = document.createElement("div");
  toolbar.className = "pf-mermaid-lb-toolbar";

  const zoomGroup = document.createElement("div");
  zoomGroup.className = "pf-mermaid-lb-group";
  const zoomOutBtn = makeControlButton("−", "zoom-out", "Zoom out", "Zoom out");
  const zoomReadout = document.createElement("span");
  zoomReadout.className = "pf-mermaid-lb-readout";
  zoomReadout.dataset.mermaidLb = "readout";
  zoomReadout.textContent = "100%";
  const zoomInBtn = makeControlButton("+", "zoom-in", "Zoom in", "Zoom in");
  const actualBtn = makeControlButton("100%", "zoom-reset", "Reset zoom to 100%", "Actual size");
  const fitBtn = makeControlButton("Fit", "zoom-fit", "Fit diagram to viewport", "Fit to view");
  zoomGroup.append(zoomOutBtn, zoomReadout, zoomInBtn, actualBtn, fitBtn);

  const actionGroup = document.createElement("div");
  actionGroup.className = "pf-mermaid-lb-group";
  const toggleSourceBtn = makeControlButton(
    "Source",
    "toggle-source",
    "View Mermaid source",
    "Toggle source view",
  );
  const copyBtn = makeControlButton(
    "Copy source",
    "copy-source",
    "Copy Mermaid source",
    "Copy source",
  );
  const closeBtn = makeControlButton("×", "close", "Close diagram viewer", "Close (Esc)");
  closeBtn.classList.add("pf-mermaid-lb-close");
  actionGroup.append(toggleSourceBtn, copyBtn, closeBtn);

  toolbar.append(zoomGroup, actionGroup);

  const stage = document.createElement("div");
  stage.className = "pf-mermaid-lb-stage";

  const canvas = document.createElement("div");
  canvas.className = "pf-mermaid-lb-canvas";
  canvas.appendChild(fragment);

  const svgEl = canvas.querySelector("svg");
  if (!svgEl) return;

  const natural = measureSvgSize(svgEl);
  svgEl.style.width = `${natural.width}px`;
  svgEl.style.height = `${natural.height}px`;
  svgEl.style.maxWidth = "none";
  svgEl.style.maxHeight = "none";

  const sourceWrap = document.createElement("div");
  sourceWrap.className = "pf-mermaid-lb-source";
  sourceWrap.hidden = true;
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = options.source;
  pre.appendChild(code);
  sourceWrap.appendChild(pre);

  stage.append(canvas, sourceWrap);
  overlay.append(toolbar, stage);
  document.body.appendChild(overlay);
  document.body.style.overflow = "hidden";

  let scale = 1;
  let tx = 0;
  let ty = 0;
  let showSource = false;
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragStartTx = 0;
  let dragStartTy = 0;

  const applyTransform = () => {
    canvas.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
    zoomReadout.textContent = `${Math.round(scale * 100)}%`;
  };

  const applyFit = () => {
    const rect = stage.getBoundingClientRect();
    scale = computeFitScale(natural.width, natural.height, rect.width, rect.height, 48);
    tx = 0;
    ty = 0;
    applyTransform();
  };

  const zoomTo = (nextScale: number, pivotClientX?: number, pivotClientY?: number) => {
    const clamped = clampMermaidZoom(nextScale);
    if (clamped === scale) return;
    if (pivotClientX !== undefined && pivotClientY !== undefined) {
      const rect = stage.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = pivotClientX - cx - tx;
      const dy = pivotClientY - cy - ty;
      const ratio = clamped / scale;
      tx -= dx * (ratio - 1);
      ty -= dy * (ratio - 1);
    }
    scale = clamped;
    applyTransform();
  };

  const setSourceMode = (next: boolean) => {
    showSource = next;
    canvas.hidden = next;
    sourceWrap.hidden = !next;
    zoomGroup.hidden = next;
    zoomGroup.inert = next;
    for (const btn of [zoomOutBtn, zoomInBtn, actualBtn, fitBtn]) {
      btn.disabled = next;
    }
    toggleSourceBtn.textContent = next ? "Diagram" : "Source";
    toggleSourceBtn.setAttribute(
      "aria-label",
      next ? "Show rendered diagram" : "View Mermaid source",
    );
  };

  zoomOutBtn.addEventListener("click", () => zoomTo(scale / MERMAID_ZOOM_STEP));
  zoomInBtn.addEventListener("click", () => zoomTo(scale * MERMAID_ZOOM_STEP));
  actualBtn.addEventListener("click", () => {
    scale = 1;
    tx = 0;
    ty = 0;
    applyTransform();
  });
  fitBtn.addEventListener("click", applyFit);
  toggleSourceBtn.addEventListener("click", () => setSourceMode(!showSource));
  closeBtn.addEventListener("click", closeMermaidLightbox);

  const triggerElement = options.triggerElement ?? null;
  const onNavigate = () => closeMermaidLightbox();
  let observer: MutationObserver | null = null;
  if (triggerElement && typeof MutationObserver !== "undefined" && document.body) {
    observer = new MutationObserver(() => {
      if (!triggerElement.isConnected) {
        closeMermaidLightbox();
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  const session: LightboxSession = {
    overlay,
    previousFocus,
    previousOverflow,
    copyTimer: null,
    observer,
    onNavigate,
    onKeyDown: (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closeMermaidLightbox();
      } else if (ev.key === "Tab") {
        const focusables = getVisibleFocusableElements(overlay);
        if (focusables.length === 0) return;
        const first = focusables[0] as HTMLElement;
        const last = focusables[focusables.length - 1] as HTMLElement;
        const active = document.activeElement;
        if (
          ev.shiftKey &&
          (!active || !focusables.includes(active as HTMLElement) || active === first)
        ) {
          ev.preventDefault();
          last.focus();
        } else if (
          !ev.shiftKey &&
          (!active || !focusables.includes(active as HTMLElement) || active === last)
        ) {
          ev.preventDefault();
          first.focus();
        }
      } else if (!ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        if (!showSource && (ev.key === "+" || ev.key === "=")) {
          ev.preventDefault();
          zoomTo(scale * MERMAID_ZOOM_STEP);
        } else if (!showSource && ev.key === "-") {
          ev.preventDefault();
          zoomTo(scale / MERMAID_ZOOM_STEP);
        } else if (!showSource && ev.key === "0") {
          ev.preventDefault();
          applyFit();
        }
      }
    },
    onResize: () => {
      if (!showSource) applyFit();
    },
  };

  copyBtn.addEventListener("click", async () => {
    const didCopy = await copyTextWithFallback(options.source);
    if (activeSession !== session) return;
    copyBtn.textContent = didCopy ? "Copied" : "Copy unavailable";
    if (session.copyTimer !== null) window.clearTimeout(session.copyTimer);
    session.copyTimer = window.setTimeout(() => {
      if (activeSession !== session) return;
      copyBtn.textContent = "Copy source";
      session.copyTimer = null;
    }, 1500);
  });

  // Backdrop click closes when clicking outside the SVG/source surface.
  stage.addEventListener("click", (ev) => {
    if (ev.target === stage) {
      closeMermaidLightbox();
    }
  });

  // Wheel zoom (pinch ctrlKey or regular scroll zooms around pointer).
  stage.addEventListener(
    "wheel",
    (ev) => {
      if (showSource) return;
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomTo(scale * factor, ev.clientX, ev.clientY);
    },
    { passive: false },
  );

  // Drag-to-pan pointer handlers.
  let activePointerId: number | null = null;
  stage.addEventListener("pointerdown", (ev) => {
    if (showSource || ev.button !== 0 || activePointerId !== null) return;
    if (ev.target === stage) return;
    dragging = true;
    activePointerId = ev.pointerId;
    dragStartX = ev.clientX;
    dragStartY = ev.clientY;
    dragStartTx = tx;
    dragStartTy = ty;
    stage.classList.add("is-dragging");
    try {
      stage.setPointerCapture?.(ev.pointerId);
    } catch {
      // ignore unsupported capture
    }
  });
  stage.addEventListener("pointermove", (ev) => {
    if (!dragging || (activePointerId !== null && ev.pointerId !== activePointerId)) return;
    tx = dragStartTx + (ev.clientX - dragStartX);
    ty = dragStartTy + (ev.clientY - dragStartY);
    applyTransform();
  });
  const endDrag = (ev: PointerEvent) => {
    if (!dragging) return;
    if (activePointerId !== null && ev.pointerId !== activePointerId) return;
    const pointerId = activePointerId ?? ev.pointerId;
    dragging = false;
    activePointerId = null;
    stage.classList.remove("is-dragging");
    try {
      if (typeof stage.hasPointerCapture !== "function" || stage.hasPointerCapture(pointerId)) {
        stage.releasePointerCapture?.(pointerId);
      }
    } catch {
      // ignore released capture
    }
  };
  stage.addEventListener("pointerup", endDrag);
  stage.addEventListener("pointercancel", endDrag);
  stage.addEventListener("lostpointercapture", endDrag);

  // Double-click toggles between fit and 200% inspection.
  canvas.addEventListener("dblclick", (ev) => {
    if (showSource) return;
    ev.preventDefault();
    if (Math.abs(scale - 2.0) < 0.15) {
      applyFit();
    } else {
      zoomTo(2.0, ev.clientX, ev.clientY);
    }
  });

  activeSession = session;
  window.addEventListener("keydown", session.onKeyDown, true);
  window.addEventListener("resize", session.onResize);
  window.addEventListener("pagehide", session.onNavigate);
  window.addEventListener("popstate", session.onNavigate);
  window.addEventListener("hashchange", session.onNavigate);
  applyFit();
  closeBtn.focus();
}
