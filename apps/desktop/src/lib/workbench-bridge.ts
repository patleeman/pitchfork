// Dedicated live Workbench context bridge + agent SEE/INTERACT RPC handler.
// Connects a lightweight WebSocket to `fkd`'s `/api/ws` (skipped in `?demo=1`),
// pushes live Workbench state (debounced ~200ms), applies inbound `workbench_command`
// actions, and serves `client_rpc` requests (`browser.*`, `design.screenshot`).

import {
  api,
  closeTab,
  type DataState,
  data,
  openArtifact,
  openTab,
  openThreadTab,
  setActiveTab,
  setBenchSide,
  type Tab,
  type TabKind,
  type UiState,
  ui,
} from "./app";
import { isEmbedRequest, wantsDemoMode } from "./embed";
import { browserEvalJs, browserScreenshot, parseFileTabRef, validateBrowserUrl } from "./native";

export const MAX_SELECTION_TEXT_CHARS = 2_000;
export const WORKBENCH_CONTEXT_DEBOUNCE_MS = 200;
export const WORKBENCH_CAPABILITIES = ["workbench", "browser", "design"] as const;

const VALID_TAB_KINDS = new Set<TabKind>([
  "newtab",
  "library",
  "page",
  "design",
  "wiki",
  "file",
  "browser",
  "settings",
  "thread",
]);

export interface WorkbenchTabContextPayload {
  id: string;
  kind: string;
  title: string;
  artifactId?: string;
  path?: string;
  url?: string;
}

export interface WorkbenchContextStatePayload {
  open: boolean;
  side: "left" | "right";
  activeTab?: WorkbenchTabContextPayload;
  tabs: WorkbenchTabContextPayload[];
  selectionText?: string;
  selectedElementIds?: string[];
  browserTitle?: string;
  browserUrl?: string;
  updatedAt: string;
}

export interface WorkbenchCommandMessage {
  type?: "workbench_command";
  action?: "open" | "focus" | "close" | string;
  tabKind?: string;
  artifactId?: string;
  path?: string;
  url?: string;
  title?: string;
  focus?: boolean;
  side?: "left" | "right";
  open?: boolean;
  tabId?: string;
}

export interface ClientRpcRequest {
  type?: "client_rpc";
  id: string;
  method: string;
  params?: Record<string, unknown>;
}

export interface ClientRpcResultFrame {
  type: "client_rpc_result";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface BrowserStateSnapshot {
  open: boolean;
  tabId: string | null;
  url: string | null;
  title: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface BrowserController {
  tabId: string;
  getState(): BrowserStateSnapshot;
  navigate(url: string): Promise<BrowserStateSnapshot>;
  back(): Promise<BrowserStateSnapshot>;
  forward(): Promise<BrowserStateSnapshot>;
  reload(): Promise<BrowserStateSnapshot>;
}

export interface DesignScreenshotResult {
  pngBase64: string;
  width: number;
  height: number;
}

// ----- Browser controller registry -------------------------------------------------

const browserControllers = new Map<string, BrowserController>();
const browserReadyWaiters = new Set<(controller: BrowserController) => void>();

export function registerBrowserController(controller: BrowserController): () => void {
  browserControllers.set(controller.tabId, controller);
  for (const waiter of Array.from(browserReadyWaiters)) {
    waiter(controller);
  }
  return () => {
    if (browserControllers.get(controller.tabId) === controller) {
      browserControllers.delete(controller.tabId);
    }
  };
}

export function getActiveBrowserController(preferredTabId?: string): BrowserController | null {
  if (preferredTabId && browserControllers.has(preferredTabId)) {
    return browserControllers.get(preferredTabId) ?? null;
  }
  const activeTab = ui.get().tabs.find((t) => t.id === ui.get().activeTab);
  if (activeTab?.kind === "browser") {
    const active = browserControllers.get(activeTab.id);
    if (active) return active;
  }
  // Fallback to any registered browser tab (most recently inserted).
  let last: BrowserController | null = null;
  for (const ctrl of browserControllers.values()) last = ctrl;
  return last;
}

function waitForBrowserController(timeoutMs = 1500): Promise<BrowserController | null> {
  const existing = getActiveBrowserController();
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve) => {
    const onReady = (ctrl: BrowserController) => {
      clearTimeout(timer);
      browserReadyWaiters.delete(onReady);
      resolve(ctrl);
    };
    const timer = setTimeout(() => {
      browserReadyWaiters.delete(onReady);
      resolve(getActiveBrowserController());
    }, timeoutMs);
    browserReadyWaiters.add(onReady);
  });
}

// ----- Context serialization -------------------------------------------------------

export function truncateSelectionText(
  raw: string | null | undefined,
  maxChars = MAX_SELECTION_TEXT_CHARS,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

function mapTabToContext(tab: Tab, browserUrl?: string | null): WorkbenchTabContextPayload {
  const out: WorkbenchTabContextPayload = {
    id: tab.id,
    kind: tab.kind,
    title: tab.title,
  };
  if (tab.kind === "wiki" && tab.ref) {
    out.path = tab.ref;
  } else if (tab.kind === "file" && tab.ref) {
    out.path = parseFileTabRef(tab.ref)?.path ?? tab.ref;
  } else if (tab.kind === "browser") {
    const url = browserUrl ?? tab.ref;
    if (url) out.url = url;
  } else if (tab.ref) {
    out.artifactId = tab.ref;
  }
  return out;
}

export function buildWorkbenchContextState(
  uiState: Pick<UiState, "bench" | "side" | "tabs" | "activeTab">,
  _dataState?: Pick<DataState, "threads">,
  browserState?: Pick<BrowserStateSnapshot, "tabId" | "url" | "title"> | null,
  selectionText?: string | null,
  nowIso = new Date().toISOString(),
): WorkbenchContextStatePayload {
  const tabs = uiState.tabs.map((tab) =>
    mapTabToContext(tab, browserState?.tabId === tab.id ? browserState.url : undefined),
  );
  const activeTab = uiState.activeTab
    ? tabs.find((tab) => tab.id === uiState.activeTab)
    : undefined;
  const cleanSelection = truncateSelectionText(selectionText, MAX_SELECTION_TEXT_CHARS);
  const browserUrl = browserState?.url?.trim() || undefined;
  const browserTitle = browserState?.title?.trim() || undefined;

  return {
    open: uiState.bench !== "closed",
    side: uiState.side === "left" ? "left" : "right",
    ...(activeTab ? { activeTab } : {}),
    tabs,
    ...(cleanSelection ? { selectionText: cleanSelection } : {}),
    ...(browserTitle ? { browserTitle: browserTitle.slice(0, 200) } : {}),
    ...(browserUrl ? { browserUrl: browserUrl.slice(0, 1000) } : {}),
    updatedAt: nowIso,
  };
}

function readWindowSelectionText(): string | undefined {
  if (typeof document === "undefined" || typeof window === "undefined") return undefined;
  try {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed) return undefined;
    return truncateSelectionText(sel.toString(), MAX_SELECTION_TEXT_CHARS);
  } catch {
    return undefined;
  }
}

// ----- Inbound workbench_command handling ------------------------------------------

export interface WorkbenchCommandDeps {
  openTab: typeof openTab;
  openArtifact: typeof openArtifact;
  openThreadTab: typeof openThreadTab;
  setActiveTab: typeof setActiveTab;
  closeTab: typeof closeTab;
  setBenchSide: typeof setBenchSide;
  setBenchOpen: (open: boolean) => void;
  navigateBrowser?: (url: string) => Promise<unknown> | undefined;
}

const defaultCommandDeps: WorkbenchCommandDeps = {
  openTab,
  openArtifact,
  openThreadTab,
  setActiveTab,
  closeTab,
  setBenchSide,
  setBenchOpen(open: boolean) {
    const state = ui.get();
    if (open) {
      if (state.tabs.length === 0) {
        openTab("newtab");
      } else if (state.bench === "closed") {
        ui.set({ bench: "docked" });
      }
    } else if (state.bench !== "closed") {
      ui.set({ bench: "closed" });
    }
  },
  navigateBrowser(url: string) {
    const ctrl = getActiveBrowserController();
    if (ctrl) return ctrl.navigate(url);
    return undefined;
  },
};

function asNonEmptyString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function applyWorkbenchCommand(
  command: WorkbenchCommandMessage,
  deps: WorkbenchCommandDeps = defaultCommandDeps,
): { ok: boolean; error?: string } {
  if (command.side === "left" || command.side === "right") {
    deps.setBenchSide(command.side);
  }

  const action = command.action;
  if (action === "open") {
    const rawKind = asNonEmptyString(command.tabKind);
    if (!rawKind || !VALID_TAB_KINDS.has(rawKind as TabKind)) {
      return { ok: false, error: `Unsupported tabKind: ${String(command.tabKind ?? "")}` };
    }
    const kind = rawKind as TabKind;
    const artifactId = asNonEmptyString(command.artifactId);
    const tabPath = asNonEmptyString(command.path);
    const url = asNonEmptyString(command.url);
    const title = asNonEmptyString(command.title);

    if (kind === "thread" && artifactId) {
      deps.openThreadTab(artifactId, title);
    } else if (
      (kind === "page" || kind === "design" || kind === "wiki") &&
      (artifactId || tabPath)
    ) {
      deps.openArtifact(kind, (artifactId ?? tabPath) as string, title);
    } else if (kind === "browser") {
      if (url) {
        const validated = validateBrowserUrl(url);
        if (!validated) return { ok: false, error: "Only http:// and https:// URLs are allowed." };
        deps.openTab("browser", validated, title);
        void deps.navigateBrowser?.(validated);
      } else {
        deps.openTab("browser", undefined, title);
      }
    } else {
      deps.openTab(kind, artifactId ?? tabPath ?? url, title);
    }

    if (command.open === false) {
      deps.setBenchOpen(false);
    }
    return { ok: true };
  }

  if (action === "focus") {
    if (typeof command.open === "boolean") {
      deps.setBenchOpen(command.open);
    }
    const tabId = asNonEmptyString(command.tabId);
    if (tabId) {
      deps.setActiveTab(tabId);
    }
    return { ok: true };
  }

  if (action === "close") {
    const tabId = asNonEmptyString(command.tabId);
    if (tabId) {
      deps.closeTab(tabId);
    } else if (command.open === false) {
      deps.setBenchOpen(false);
    } else {
      deps.closeTab();
    }
    return { ok: true };
  }

  return { ok: false, error: `Unknown workbench_command action: ${String(action ?? "")}` };
}

// ----- Browser automation JS builders ----------------------------------------------

export function buildBrowserSnapshotScript(maxChars = 8_000): string {
  const safeMax = Math.max(100, Math.min(50_000, Math.floor(maxChars || 8_000)));
  return `(function(){
  var maxChars = ${safeMax};
  var isVisible = function(el){
    if (!el || el.nodeType !== 1) return false;
    var style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  var cssPath = function(el){
    if (el.id) return '#' + CSS.escape(el.id);
    var tag = el.tagName.toLowerCase();
    var parts = [];
    var cur = el;
    for (var i = 0; i < 4 && cur && cur.nodeType === 1; i++) {
      var name = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift('#' + CSS.escape(cur.id)); break; }
      var parent = cur.parentElement;
      if (parent) {
        var siblings = Array.prototype.filter.call(parent.children, function(c){ return c.tagName === cur.tagName; });
        if (siblings.length > 1) name += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
      }
      parts.unshift(name);
      cur = parent;
    }
    return parts.join(' > ') || tag;
  };
  var nodes = document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"],[role="tab"],[contenteditable="true"]');
  var elements = [];
  var idx = 0;
  for (var i = 0; i < nodes.length && elements.length < 150; i++) {
    var el = nodes[i];
    if (!isVisible(el)) continue;
    idx += 1;
    var ref = 'e' + idx;
    try { el.setAttribute('data-pf-ref', ref); } catch(_e) {}
    var text = (el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
    var label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || '').trim().slice(0, 120);
    var item = { ref: ref, tag: el.tagName.toLowerCase(), selector: cssPath(el) };
    var role = el.getAttribute('role');
    if (role) item.role = role;
    if (el.getAttribute('type')) item.type = el.getAttribute('type');
    if (el.getAttribute('href')) item.href = String(el.getAttribute('href')).slice(0, 300);
    if (text) item.text = text;
    if (label) item.label = label;
    elements.push(item);
  }
  var bodyText = (document.body ? (document.body.innerText || '') : '').replace(/\\n{3,}/g, '\\n\\n').trim();
  if (bodyText.length > maxChars) bodyText = bodyText.slice(0, maxChars);
  return { url: location.href, title: document.title || '', text: bodyText, elements: elements };
})()`;
}

export function buildBrowserClickScript(params: {
  selector?: string;
  ref?: string;
  text?: string;
}): string {
  const json = JSON.stringify(params);
  return `(function(){
  var p = ${json};
  var el = null;
  if (p.ref) el = document.querySelector('[data-pf-ref="' + String(p.ref).replace(/"/g, '') + '"]');
  if (!el && p.selector) el = document.querySelector(p.selector);
  if (!el && p.text) {
    var needle = String(p.text).trim().toLowerCase();
    var candidates = document.querySelectorAll('a,button,[role="button"],[role="link"],input[type="submit"],label');
    for (var i = 0; i < candidates.length; i++) {
      var c = candidates[i];
      var t = (c.innerText || c.value || c.getAttribute('aria-label') || '').trim().toLowerCase();
      if (t === needle || (needle && t.indexOf(needle) !== -1)) { el = c; break; }
    }
  }
  if (!el) throw new Error('Element not found for browser.click');
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch(_e) {}
  el.click();
  return {
    ok: true,
    tag: el.tagName.toLowerCase(),
    text: (el.innerText || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 120)
  };
})()`;
}

export function buildBrowserTypeScript(params: {
  selector?: string;
  ref?: string;
  text: string;
  clear?: boolean;
  submit?: boolean;
}): string {
  const json = JSON.stringify(params);
  return `(function(){
  var p = ${json};
  var el = null;
  if (p.ref) el = document.querySelector('[data-pf-ref="' + String(p.ref).replace(/"/g, '') + '"]');
  if (!el && p.selector) el = document.querySelector(p.selector);
  if (!el) throw new Error('Input element not found for browser.type');
  el.focus();
  if (el.isContentEditable) {
    el.textContent = p.clear === false ? (el.textContent || '') + p.text : p.text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  } else {
    var nextVal = p.clear === false ? String(el.value || '') + p.text : p.text;
    var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, nextVal);
    else el.value = nextVal;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (p.submit) {
    var form = el.form || (el.closest ? el.closest('form') : null);
    if (form && typeof form.requestSubmit === 'function') form.requestSubmit();
    else if (form && typeof form.submit === 'function') form.submit();
    else {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', bubbles: true }));
    }
  }
  return { ok: true, tag: el.tagName.toLowerCase(), length: String(p.text).length };
})()`;
}

// ----- Design / Whiteboard PNG capture ---------------------------------------------

function stripDataUrlPrefix(dataUrl: string): string {
  return dataUrl.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
}

function drawSvgToCanvas(
  ctx: CanvasRenderingContext2D,
  svg: SVGSVGElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
): Promise<void> {
  return new Promise((resolve) => {
    try {
      const clone = svg.cloneNode(true) as SVGSVGElement;
      if (!clone.getAttribute("xmlns")) {
        clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      }
      if (!clone.getAttribute("width")) clone.setAttribute("width", String(Math.max(1, dw)));
      if (!clone.getAttribute("height")) clone.setAttribute("height", String(Math.max(1, dh)));
      const xml = new XMLSerializer().serializeToString(clone);
      const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        try {
          ctx.drawImage(img, dx, dy, dw, dh);
        } finally {
          URL.revokeObjectURL(url);
          resolve();
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve();
      };
      img.src = url;
    } catch {
      resolve();
    }
  });
}

export async function captureDesignScreenshot(designId?: string): Promise<DesignScreenshotResult> {
  if (typeof document === "undefined") {
    throw new Error("Design screenshot capture requires a browser DOM environment.");
  }
  const stages = Array.from(
    document.querySelectorAll<HTMLElement>('[aria-label="Design and whiteboard canvas"]'),
  );
  const stage =
    (designId ? stages.find((el) => el.dataset.designId === designId) : undefined) ?? stages[0];
  if (!stage) {
    throw new Error(
      designId
        ? `Design '${designId}' is not currently open in Pitchfork Desktop.`
        : "No Design/Whiteboard canvas is currently open in Pitchfork Desktop.",
    );
  }
  const rect = stage.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) {
    throw new Error("Active Design canvas is hidden or has zero dimensions.");
  }

  const maxDim = 2048;
  const scale = Math.min(1, maxDim / Math.max(rect.width, rect.height));
  const width = Math.max(1, Math.round(rect.width * scale));
  const height = Math.max(1, Math.round(rect.height * scale));

  const out = document.createElement("canvas");
  out.width = width;
  out.height = height;
  const ctx = out.getContext("2d");
  if (!ctx) {
    throw new Error("Failed to acquire 2D canvas context for design screenshot.");
  }
  ctx.scale(scale, scale);

  const bg = window.getComputedStyle(stage).backgroundColor;
  ctx.fillStyle = bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent" ? bg : "#f7f7f5";
  ctx.fillRect(0, 0, rect.width, rect.height);

  // Paint whiteboard DOM boxes (shapes, stickies, text blocks, image cards).
  const wbNodes = Array.from(stage.querySelectorAll<HTMLElement>("[data-wb-id]"));
  for (const node of wbNodes) {
    if (node instanceof SVGElement) continue;
    const nr = node.getBoundingClientRect();
    const x = nr.left - rect.left;
    const y = nr.top - rect.top;
    if (nr.width <= 0 || nr.height <= 0) continue;
    const cs = window.getComputedStyle(node);
    const fill = cs.backgroundColor;
    if (fill && fill !== "rgba(0, 0, 0, 0)" && fill !== "transparent") {
      ctx.fillStyle = fill;
      ctx.fillRect(x, y, nr.width, nr.height);
    }
    const borderW = Number.parseFloat(cs.borderTopWidth) || 0;
    if (borderW > 0 && cs.borderTopColor !== "transparent") {
      ctx.strokeStyle = cs.borderTopColor;
      ctx.lineWidth = borderW;
      ctx.strokeRect(x, y, nr.width, nr.height);
    }
    const text = node.textContent?.trim();
    if (text && node.dataset.wbKind !== "image") {
      ctx.fillStyle = cs.color || "#18181b";
      ctx.font = `${cs.fontWeight || "400"} ${cs.fontSize || "13px"} ${cs.fontFamily || "sans-serif"}`;
      const lines = text.split("\n").slice(0, 12);
      const lineH = Math.max(14, (Number.parseFloat(cs.fontSize) || 13) * 1.35);
      for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i] ?? "", x + 8, y + 18 + i * lineH, Math.max(10, nr.width - 16));
      }
    }
  }

  // Paint any inline <canvas> elements.
  const canvases = Array.from(stage.querySelectorAll<HTMLCanvasElement>("canvas"));
  for (const c of canvases) {
    const cr = c.getBoundingClientRect();
    if (cr.width <= 0 || cr.height <= 0) continue;
    try {
      ctx.drawImage(c, cr.left - rect.left, cr.top - rect.top, cr.width, cr.height);
    } catch {
      // Ignore tainted canvas elements.
    }
  }

  // Paint any same-origin / data-URL <img> elements.
  const imgs = Array.from(stage.querySelectorAll<HTMLImageElement>("img"));
  for (const img of imgs) {
    if (!img.complete || img.naturalWidth === 0) continue;
    const ir = img.getBoundingClientRect();
    if (ir.width <= 0 || ir.height <= 0) continue;
    try {
      ctx.drawImage(img, ir.left - rect.left, ir.top - rect.top, ir.width, ir.height);
    } catch {
      // Ignore cross-origin tainted images.
    }
  }

  // Paint any inline <svg> elements (draw strokes, arrows, vector diagrams).
  const svgs = Array.from(stage.querySelectorAll<SVGSVGElement>("svg"));
  for (const svg of svgs) {
    const sr = svg.getBoundingClientRect();
    const dw = Math.max(sr.width, rect.width);
    const dh = Math.max(sr.height, rect.height);
    const dx = sr.left - rect.left;
    const dy = sr.top - rect.top;
    await drawSvgToCanvas(ctx, svg, dx, dy, dw, dh);
  }

  const dataUrl = out.toDataURL("image/png");
  const pngBase64 = stripDataUrlPrefix(dataUrl);
  if (!pngBase64) {
    throw new Error("Design canvas screenshot produced empty PNG data.");
  }
  return { pngBase64, width, height };
}

// ----- Inbound client_rpc dispatcher -----------------------------------------------

export interface ClientRpcDeps {
  getBrowserController: (preferredTabId?: string) => BrowserController | null;
  waitForBrowserController: (timeoutMs?: number) => Promise<BrowserController | null>;
  openTab: typeof openTab;
  evalJs: (tabId: string, script: string) => Promise<unknown>;
  browserScreenshot: (tabId: string) => Promise<DesignScreenshotResult>;
  captureDesignScreenshot: (designId?: string) => Promise<DesignScreenshotResult>;
}

const defaultRpcDeps: ClientRpcDeps = {
  getBrowserController: getActiveBrowserController,
  waitForBrowserController,
  openTab,
  evalJs: browserEvalJs,
  browserScreenshot,
  captureDesignScreenshot,
};

function emptyBrowserState(): BrowserStateSnapshot {
  return {
    open: false,
    tabId: null,
    url: null,
    title: null,
    loading: false,
    canGoBack: false,
    canGoForward: false,
  };
}

export async function handleClientRpcRequest(
  req: ClientRpcRequest,
  deps: ClientRpcDeps = defaultRpcDeps,
): Promise<ClientRpcResultFrame> {
  const id = req.id;
  const params = req.params ?? {};

  try {
    switch (req.method) {
      case "browser.state": {
        const ctrl = deps.getBrowserController();
        return {
          type: "client_rpc_result",
          id,
          ok: true,
          result: ctrl ? ctrl.getState() : emptyBrowserState(),
        };
      }

      case "browser.navigate": {
        const url = asNonEmptyString(params.url);
        const action =
          params.action === "back" || params.action === "forward" || params.action === "reload"
            ? params.action
            : undefined;
        if (!url && !action) {
          throw new Error("Specify either url or action ('back' | 'forward' | 'reload').");
        }
        let ctrl = deps.getBrowserController();
        if (url) {
          const validated = validateBrowserUrl(url);
          if (!validated) {
            throw new Error("Only http:// and https:// URLs are allowed in Browser.");
          }
          if (!ctrl) {
            deps.openTab("browser", validated);
            ctrl = await deps.waitForBrowserController(1500);
          }
          if (!ctrl) {
            return {
              type: "client_rpc_result",
              id,
              ok: true,
              result: {
                open: true,
                tabId: null,
                url: validated,
                title: null,
                loading: true,
                canGoBack: false,
                canGoForward: false,
              } satisfies BrowserStateSnapshot,
            };
          }
          const state = await ctrl.navigate(validated);
          return { type: "client_rpc_result", id, ok: true, result: state };
        }
        if (!ctrl) {
          throw new Error("No Browser tab is currently open.");
        }
        const state =
          action === "back"
            ? await ctrl.back()
            : action === "forward"
              ? await ctrl.forward()
              : await ctrl.reload();
        return { type: "client_rpc_result", id, ok: true, result: state };
      }

      case "browser.snapshot": {
        const ctrl = deps.getBrowserController();
        if (!ctrl) throw new Error("No Browser tab is currently open.");
        const maxChars =
          typeof params.maxChars === "number" && Number.isFinite(params.maxChars)
            ? params.maxChars
            : 8_000;
        const result = await deps.evalJs(ctrl.tabId, buildBrowserSnapshotScript(maxChars));
        return { type: "client_rpc_result", id, ok: true, result };
      }

      case "browser.click": {
        const ctrl = deps.getBrowserController();
        if (!ctrl) throw new Error("No Browser tab is currently open.");
        const selector = asNonEmptyString(params.selector);
        const ref = asNonEmptyString(params.ref);
        const text = asNonEmptyString(params.text);
        if (!selector && !ref && !text) {
          throw new Error("Specify selector, ref, or text for browser.click.");
        }
        const result = await deps.evalJs(
          ctrl.tabId,
          buildBrowserClickScript({ selector, ref, text }),
        );
        return { type: "client_rpc_result", id, ok: true, result };
      }

      case "browser.type": {
        const ctrl = deps.getBrowserController();
        if (!ctrl) throw new Error("No Browser tab is currently open.");
        if (typeof params.text !== "string") {
          throw new Error("text is required for browser.type.");
        }
        const selector = asNonEmptyString(params.selector);
        const ref = asNonEmptyString(params.ref);
        if (!selector && !ref) {
          throw new Error("Specify selector or ref for browser.type.");
        }
        const result = await deps.evalJs(
          ctrl.tabId,
          buildBrowserTypeScript({
            selector,
            ref,
            text: params.text,
            ...(typeof params.clear === "boolean" ? { clear: params.clear } : {}),
            ...(typeof params.submit === "boolean" ? { submit: params.submit } : {}),
          }),
        );
        return { type: "client_rpc_result", id, ok: true, result };
      }

      case "browser.eval": {
        const ctrl = deps.getBrowserController();
        if (!ctrl) throw new Error("No Browser tab is currently open.");
        const script = asNonEmptyString(params.script);
        if (!script) throw new Error("script is required for browser.eval.");
        const result = await deps.evalJs(ctrl.tabId, script);
        return { type: "client_rpc_result", id, ok: true, result };
      }

      case "browser.screenshot": {
        const ctrl = deps.getBrowserController();
        if (!ctrl) throw new Error("No Browser tab is currently open.");
        const result = await deps.browserScreenshot(ctrl.tabId);
        return { type: "client_rpc_result", id, ok: true, result };
      }

      case "design.screenshot": {
        const designId = asNonEmptyString(params.designId);
        const result = await deps.captureDesignScreenshot(designId);
        return { type: "client_rpc_result", id, ok: true, result };
      }

      default:
        return {
          type: "client_rpc_result",
          id,
          ok: false,
          error: `Unsupported client RPC method: ${req.method}`,
        };
    }
  } catch (err) {
    return {
      type: "client_rpc_result",
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ----- Live bridge mount -----------------------------------------------------------

function isDemoQuery(): boolean {
  try {
    return wantsDemoMode(window.location.search);
  } catch {
    return false;
  }
}

function getOrCreateClientId(): string {
  const key = "pitchfork.desktop.workbenchClientId";
  if (isEmbedRequest()) {
    return `embed_${Math.random().toString(36).slice(2, 8)}`;
  }
  try {
    const existing = localStorage.getItem(key);
    if (existing?.trim()) return existing.trim();
    const generated = `desktop_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    localStorage.setItem(key, generated);
    return generated;
  } catch {
    return `desktop_${Math.random().toString(36).slice(2, 8)}`;
  }
}

export function mountWorkbenchBridge(): () => void {
  if (typeof window === "undefined" || isDemoQuery()) {
    return () => undefined;
  }

  const clientId = getOrCreateClientId();
  let ws: WebSocket | null = null;
  let activeUrl: string | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let attemptNo = 0;
  let disposed = false;

  const sendJson = (payload: unknown) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore transient send errors.
    }
  };

  const pushContextNow = () => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const browserCtrl = getActiveBrowserController();
    const state = buildWorkbenchContextState(
      ui.get(),
      data.get(),
      browserCtrl ? browserCtrl.getState() : null,
      readWindowSelectionText(),
    );
    sendJson({
      type: "workbench_context",
      clientId,
      capabilities: [...WORKBENCH_CAPABILITIES],
      state,
    });
  };

  const schedulePush = () => {
    if (disposed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      pushContextNow();
    }, WORKBENCH_CONTEXT_DEBOUNCE_MS);
  };

  const closeSocket = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (ws) {
      const closing = ws;
      ws = null;
      activeUrl = null;
      try {
        closing.onopen = null;
        closing.onmessage = null;
        closing.onclose = null;
        closing.close();
      } catch {
        // Ignore close errors.
      }
    }
  };

  const ensureSocket = () => {
    if (disposed || isDemoQuery()) {
      closeSocket();
      return;
    }
    const mode = data.get().mode;
    if (mode !== "live") {
      closeSocket();
      return;
    }
    let nextUrl: string;
    try {
      nextUrl = api().wsUrl();
    } catch {
      return;
    }
    if (ws && activeUrl === nextUrl && ws.readyState !== WebSocket.CLOSED) {
      return;
    }
    closeSocket();
    activeUrl = nextUrl;

    let socket: WebSocket;
    try {
      socket = new WebSocket(nextUrl);
    } catch {
      return;
    }
    ws = socket;

    socket.onopen = () => {
      if (disposed || ws !== socket) return;
      attemptNo = 0;
      sendJson({
        type: "client_hello",
        clientId,
        capabilities: [...WORKBENCH_CAPABILITIES],
      });
      pushContextNow();
    };

    socket.onmessage = (event) => {
      if (disposed || ws !== socket) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "workbench_command") {
        applyWorkbenchCommand(msg as unknown as WorkbenchCommandMessage);
        schedulePush();
        return;
      }
      if (
        msg.type === "client_rpc" &&
        typeof msg.id === "string" &&
        typeof msg.method === "string"
      ) {
        void handleClientRpcRequest({
          type: "client_rpc",
          id: msg.id,
          method: msg.method,
          ...(msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
            ? { params: msg.params as Record<string, unknown> }
            : {}),
        }).then((frame) => {
          if (!disposed && ws === socket) sendJson(frame);
        });
      }
    };

    socket.onclose = () => {
      if (disposed || ws !== socket) return;
      ws = null;
      activeUrl = null;
      if (data.get().mode !== "live") return;
      const delay = Math.min(15_000, 800 * 2 ** Math.min(attemptNo, 4));
      attemptNo += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        ensureSocket();
      }, delay);
    };
  };

  const unsubUi = ui.subscribe(() => {
    schedulePush();
  });
  const unsubData = data.subscribe(() => {
    ensureSocket();
    schedulePush();
  });
  const onSelectionChange = () => schedulePush();
  document.addEventListener("selectionchange", onSelectionChange);

  ensureSocket();

  return () => {
    disposed = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    document.removeEventListener("selectionchange", onSelectionChange);
    unsubUi();
    unsubData();
    closeSocket();
  };
}
