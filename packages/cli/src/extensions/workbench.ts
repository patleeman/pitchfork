import crypto from "node:crypto";
import path from "node:path";
import type { WorkbenchContextState, WorkbenchTabContext } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension, PitchforkRuntime } from "@pitchfork/runtime";
import type { WebSocket } from "ws";

const MAX_SELECTION_TEXT_CHARS = 2_000;
const MAX_TABS = 50;
const MAX_SELECTED_ELEMENTS = 200;
const WORKBENCH_FRESHNESS_MS = 10 * 60 * 1000;
const DEFAULT_CLIENT_RPC_TIMEOUT_MS = 15_000;

interface ConnectedWsClient {
  readonly ws: WebSocket;
  readonly connectedAtMs: number;
  clientId?: string;
  state?: WorkbenchContextState;
  readonly capabilities: Set<string>;
  lastUpdatedMs: number;
}

interface HttpWorkbenchContext {
  readonly clientId: string;
  readonly state: WorkbenchContextState;
  readonly lastUpdatedMs: number;
}

interface PendingClientRpc {
  readonly id: string;
  readonly method: string;
  readonly ws: WebSocket;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
}

export interface ActiveWorkbenchContextResult {
  readonly connected: boolean;
  readonly clientId?: string;
  readonly state?: WorkbenchContextState;
  readonly transport?: "ws" | "http";
}

function sanitizeTab(raw: unknown): WorkbenchTabContext | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
  const kind = typeof rec["kind"] === "string" ? rec["kind"].trim() : "";
  const title = typeof rec["title"] === "string" ? rec["title"].trim() : "";
  if (!id || !kind) return null;
  const artifactId =
    typeof rec["artifactId"] === "string" && rec["artifactId"].trim().length > 0
      ? rec["artifactId"].trim()
      : undefined;
  const tabPath =
    typeof rec["path"] === "string" && rec["path"].trim().length > 0
      ? rec["path"].trim()
      : undefined;
  const url =
    typeof rec["url"] === "string" && rec["url"].trim().length > 0 ? rec["url"].trim() : undefined;
  return {
    id: id.slice(0, 128),
    kind: kind.slice(0, 64),
    title: (title || kind).slice(0, 200),
    ...(artifactId !== undefined ? { artifactId: artifactId.slice(0, 128) } : {}),
    ...(tabPath !== undefined ? { path: tabPath.slice(0, 400) } : {}),
    ...(url !== undefined ? { url: url.slice(0, 1000) } : {}),
  };
}

export function sanitizeWorkbenchContextState(raw: unknown): WorkbenchContextState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid workbench context state");
  }
  const rec = raw as Record<string, unknown>;
  const open = rec["open"] === true;
  const side: "left" | "right" = rec["side"] === "left" ? "left" : "right";
  const activeTab = sanitizeTab(rec["activeTab"]) ?? undefined;
  const rawTabs = Array.isArray(rec["tabs"]) ? rec["tabs"] : [];
  const tabs: WorkbenchTabContext[] = [];
  for (const item of rawTabs) {
    if (tabs.length >= MAX_TABS) break;
    const clean = sanitizeTab(item);
    if (clean) tabs.push(clean);
  }
  const selectionText =
    typeof rec["selectionText"] === "string" && rec["selectionText"].length > 0
      ? rec["selectionText"].slice(0, MAX_SELECTION_TEXT_CHARS)
      : undefined;
  const selectedElementIds = Array.isArray(rec["selectedElementIds"])
    ? rec["selectedElementIds"]
        .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        .slice(0, MAX_SELECTED_ELEMENTS)
        .map((x) => x.trim().slice(0, 128))
    : undefined;
  const browserTitle =
    typeof rec["browserTitle"] === "string" && rec["browserTitle"].trim().length > 0
      ? rec["browserTitle"].trim().slice(0, 200)
      : undefined;
  const browserUrl =
    typeof rec["browserUrl"] === "string" && rec["browserUrl"].trim().length > 0
      ? rec["browserUrl"].trim().slice(0, 1000)
      : undefined;
  const rawUpdatedAt = typeof rec["updatedAt"] === "string" ? rec["updatedAt"].trim() : "";
  const updatedAt =
    rawUpdatedAt && Number.isFinite(Date.parse(rawUpdatedAt))
      ? rawUpdatedAt
      : new Date().toISOString();

  return {
    open,
    side,
    ...(activeTab !== undefined ? { activeTab } : {}),
    tabs,
    ...(selectionText !== undefined ? { selectionText } : {}),
    ...(selectedElementIds && selectedElementIds.length > 0 ? { selectedElementIds } : {}),
    ...(browserTitle !== undefined ? { browserTitle } : {}),
    ...(browserUrl !== undefined ? { browserUrl } : {}),
    updatedAt,
  };
}

function capitalizeKind(kind: string): string {
  const clean = kind.trim();
  if (!clean) return "Tab";
  return clean[0]!.toUpperCase() + clean.slice(1);
}

function compactOneLine(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * Formats a compact 1–2 line live Workbench context hint for injection into Main
 * model prompts (never stored as fake human text in the immutable ledger).
 */
export function formatWorkbenchPromptHint(
  state: WorkbenchContextState,
  nowMs = Date.now(),
): string | undefined {
  if (!state.open || !state.activeTab) return undefined;
  const updatedMs = Date.parse(state.updatedAt);
  if (!Number.isFinite(updatedMs) || nowMs - updatedMs > WORKBENCH_FRESHNESS_MS) {
    return undefined;
  }

  const tab = state.activeTab;
  const kindLabel = capitalizeKind(tab.kind);
  const title =
    tab.kind === "browser" && state.browserTitle
      ? compactOneLine(state.browserTitle, 80)
      : compactOneLine(tab.title, 80);
  const ref =
    tab.kind === "browser"
      ? (state.browserUrl ?? tab.url)
      : (tab.artifactId ?? tab.path ?? tab.url);

  const details: string[] = [
    `viewing ${kindLabel} "${title}"${ref ? ` (${compactOneLine(ref, 120)})` : ""}`,
  ];

  if (state.selectionText?.trim()) {
    details.push(`selected: "${compactOneLine(state.selectionText, 200)}"`);
  }
  if (state.selectedElementIds && state.selectedElementIds.length > 0) {
    const shown = state.selectedElementIds.slice(0, 8).join(", ");
    const extra =
      state.selectedElementIds.length > 8 ? ` (+${state.selectedElementIds.length - 8} more)` : "";
    details.push(`selected elements: ${shown}${extra}`);
  }
  const otherTabs = state.tabs
    .filter((t) => t.id !== tab.id)
    .map((t) => compactOneLine(t.title || capitalizeKind(t.kind), 40))
    .filter(Boolean);
  if (otherTabs.length > 0) {
    const shownTabs = otherTabs.slice(0, 6).join(", ");
    const moreTabs = otherTabs.length > 6 ? ` (+${otherTabs.length - 6})` : "";
    details.push(`other tabs: ${shownTabs}${moreTabs}`);
  }

  return `[User Workbench: open (${state.side}) · ${details.join("; ")}]`;
}

/**
 * In-memory live Workbench viewport + correlated Desktop Client RPC hub on `fkd`.
 */
export class WorkbenchHub {
  readonly #wsClients = new Map<WebSocket, ConnectedWsClient>();
  readonly #httpContexts = new Map<string, HttpWorkbenchContext>();
  readonly #pendingRpcs = new Map<string, PendingClientRpc>();

  registerSocket(ws: WebSocket): void {
    const now = Date.now();
    this.#wsClients.set(ws, {
      ws,
      connectedAtMs: now,
      capabilities: new Set(),
      lastUpdatedMs: 0,
    });
  }

  unregisterSocket(ws: WebSocket): void {
    this.#wsClients.delete(ws);
    for (const [id, pending] of Array.from(this.#pendingRpcs.entries())) {
      if (pending.ws === ws) {
        clearTimeout(pending.timer);
        this.#pendingRpcs.delete(id);
        pending.reject(
          new Error(`Desktop client disconnected before responding to RPC '${pending.method}'.`),
        );
      }
    }
  }

  handleSocketMessage(ws: WebSocket, message: Record<string, unknown>): boolean {
    const entry = this.#wsClients.get(ws);
    if (!entry) return false;

    if (message["type"] === "client_hello" || message["type"] === "client_capabilities") {
      if (typeof message["clientId"] === "string" && message["clientId"].trim().length > 0) {
        entry.clientId = message["clientId"].trim().slice(0, 128);
      }
      if (Array.isArray(message["capabilities"])) {
        for (const cap of message["capabilities"]) {
          if (typeof cap === "string" && cap.trim().length > 0) {
            entry.capabilities.add(cap.trim());
          }
        }
      }
      entry.lastUpdatedMs = Math.max(entry.lastUpdatedMs, Date.now());
      return true;
    }

    if (message["type"] === "workbench_context") {
      const clientId =
        typeof message["clientId"] === "string" && message["clientId"].trim().length > 0
          ? message["clientId"].trim().slice(0, 128)
          : (entry.clientId ?? "desktop");
      const state = sanitizeWorkbenchContextState(message["state"]);
      entry.clientId = clientId;
      entry.state = state;
      entry.lastUpdatedMs = Date.now();
      if (Array.isArray(message["capabilities"])) {
        for (const cap of message["capabilities"]) {
          if (typeof cap === "string" && cap.trim().length > 0) {
            entry.capabilities.add(cap.trim());
          }
        }
      }
      this.#httpContexts.delete(clientId);
      return true;
    }

    if (message["type"] === "client_rpc_result") {
      const id = typeof message["id"] === "string" ? message["id"] : "";
      if (!id) return true;
      const pending = this.#pendingRpcs.get(id);
      if (!pending || pending.ws !== ws) return true;
      clearTimeout(pending.timer);
      this.#pendingRpcs.delete(id);
      if (message["ok"] === true) {
        pending.resolve(message["result"]);
      } else {
        const errMsg =
          typeof message["error"] === "string" && message["error"].trim().length > 0
            ? message["error"].trim()
            : `Desktop client RPC '${pending.method}' failed`;
        pending.reject(new Error(errMsg));
      }
      return true;
    }

    return false;
  }

  updateHttpContext(clientId: string, rawState: unknown): WorkbenchContextState {
    const cleanId = clientId.trim().slice(0, 128) || "desktop-http";
    const state = sanitizeWorkbenchContextState(rawState);
    const now = Date.now();

    // If a live WS client already owns this clientId, update it in place.
    for (const entry of this.#wsClients.values()) {
      if (entry.clientId === cleanId && entry.ws.readyState === entry.ws.OPEN) {
        entry.state = state;
        entry.lastUpdatedMs = now;
        this.#httpContexts.delete(cleanId);
        return state;
      }
    }

    this.#httpContexts.set(cleanId, { clientId: cleanId, state, lastUpdatedMs: now });
    return state;
  }

  getActiveContext(): ActiveWorkbenchContextResult {
    let bestWs: ConnectedWsClient | undefined;
    for (const entry of this.#wsClients.values()) {
      if (entry.ws.readyState !== entry.ws.OPEN || !entry.state) continue;
      if (!bestWs || entry.lastUpdatedMs >= bestWs.lastUpdatedMs) {
        bestWs = entry;
      }
    }

    let bestHttp: HttpWorkbenchContext | undefined;
    for (const ctx of this.#httpContexts.values()) {
      if (!bestHttp || ctx.lastUpdatedMs >= bestHttp.lastUpdatedMs) {
        bestHttp = ctx;
      }
    }

    if (bestWs?.state && (!bestHttp || bestWs.lastUpdatedMs >= bestHttp.lastUpdatedMs)) {
      return {
        connected: true,
        ...(bestWs.clientId !== undefined ? { clientId: bestWs.clientId } : {}),
        state: bestWs.state,
        transport: "ws",
      };
    }

    if (bestHttp) {
      return {
        connected: true,
        clientId: bestHttp.clientId,
        state: bestHttp.state,
        transport: "http",
      };
    }

    return { connected: false };
  }

  buildMainTurnContextHint(nowMs = Date.now()): string | undefined {
    const active = this.getActiveContext();
    if (!active.connected || !active.state) return undefined;
    return formatWorkbenchPromptHint(active.state, nowMs);
  }

  #selectActiveDesktopSocket(): ConnectedWsClient | null {
    let best: ConnectedWsClient | null = null;
    let bestRank = -1;

    for (const entry of this.#wsClients.values()) {
      if (entry.ws.readyState !== entry.ws.OPEN) continue;
      let rank = 1;
      if (entry.capabilities.size > 0 && entry.state) {
        rank = 3;
      } else if (entry.capabilities.size > 0 || entry.state) {
        rank = 2;
      }
      if (
        !best ||
        rank > bestRank ||
        (rank === bestRank &&
          (entry.lastUpdatedMs > best.lastUpdatedMs ||
            (entry.lastUpdatedMs === best.lastUpdatedMs &&
              entry.connectedAtMs > best.connectedAtMs)))
      ) {
        best = entry;
        bestRank = rank;
      }
    }
    return best;
  }

  sendWorkbenchCommand(command: Record<string, unknown>): {
    readonly ok: boolean;
    readonly sent: boolean;
    readonly clientId?: string;
    readonly error?: string;
  } {
    const target = this.#selectActiveDesktopSocket();
    if (!target) {
      return {
        ok: false,
        sent: false,
        error: "No connected Pitchfork Desktop client available to receive workbench command.",
      };
    }
    target.ws.send(JSON.stringify({ type: "workbench_command", ...command }));
    return {
      ok: true,
      sent: true,
      ...(target.clientId !== undefined ? { clientId: target.clientId } : {}),
    };
  }

  sendClientRpc<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = DEFAULT_CLIENT_RPC_TIMEOUT_MS,
  ): Promise<T> {
    const target = this.#selectActiveDesktopSocket();
    if (!target) {
      return Promise.reject(
        new Error(
          `No connected Pitchfork Desktop client available for RPC '${method}'. Open Pitchfork Desktop and connect to this daemon.`,
        ),
      );
    }

    const id = `rpc_${crypto.randomBytes(8).toString("hex")}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingRpcs.delete(id);
        reject(new Error(`Desktop client RPC '${method}' timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();

      this.#pendingRpcs.set(id, {
        id,
        method,
        ws: target.ws,
        timer,
        resolve: (value) => resolve(value as T),
        reject,
      });

      try {
        target.ws.send(
          JSON.stringify({
            type: "client_rpc",
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
        );
      } catch (err) {
        clearTimeout(timer);
        this.#pendingRpcs.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    for (const [id, pending] of Array.from(this.#pendingRpcs.entries())) {
      clearTimeout(pending.timer);
      this.#pendingRpcs.delete(id);
      pending.reject(new Error(`Workbench hub closed while awaiting RPC '${pending.method}'.`));
    }
    this.#wsClients.clear();
    this.#httpContexts.clear();
  }
}

const hubs = new WeakMap<PitchforkRuntime, WorkbenchHub>();

export function workbenchHubFor(runtime: PitchforkRuntime): WorkbenchHub {
  let hub = hubs.get(runtime);
  if (!hub) {
    hub = new WorkbenchHub();
    hubs.set(runtime, hub);
  }
  return hub;
}

function pickArg(args: Record<string, unknown>, camel: string, snake?: string): unknown {
  if (args[camel] !== undefined) return args[camel];
  if (snake && args[snake] !== undefined) return args[snake];
  return undefined;
}

function asOptionalString(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractBase64Png(raw: unknown): {
  readonly buffer: Buffer;
  readonly width?: number;
  readonly height?: number;
} {
  let base64: string | undefined;
  let width: number | undefined;
  let height: number | undefined;

  if (typeof raw === "string") {
    base64 = raw;
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const candidate =
      rec["pngBase64"] ?? rec["base64"] ?? rec["data"] ?? rec["imageBase64"] ?? rec["png"];
    if (typeof candidate === "string") base64 = candidate;
    if (typeof rec["width"] === "number" && Number.isFinite(rec["width"])) {
      width = Math.round(rec["width"]);
    }
    if (typeof rec["height"] === "number" && Number.isFinite(rec["height"])) {
      height = Math.round(rec["height"]);
    }
  }

  if (!base64) {
    throw new Error("Desktop client screenshot response did not include base64 PNG data.");
  }
  const stripped = base64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
  if (!stripped) {
    throw new Error("Desktop client returned empty screenshot data.");
  }
  const buffer = Buffer.from(stripped, "base64");
  if (buffer.byteLength === 0) {
    throw new Error("Desktop client returned invalid base64 screenshot data.");
  }
  return {
    buffer,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

function storeScreenshotBlob(
  runtime: PitchforkRuntime,
  raw: unknown,
): {
  readonly blobHash: string;
  readonly path: string;
  readonly url: string;
  readonly bytes: number;
  readonly width?: number;
  readonly height?: number;
} {
  const { buffer, width, height } = extractBase64Png(raw);
  const put = runtime.store.blobs.put(buffer);
  const hex = put.blobHash.slice("sha256:".length);
  const blobPath = path.join(runtime.store.dataDir, "blobs", hex.slice(0, 2), hex);
  return {
    blobHash: put.blobHash,
    path: blobPath,
    url: `/api/v1/blobs/${encodeURIComponent(put.blobHash)}`,
    bytes: put.bytes,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

export function createWorkbenchExtension(): PitchforkExtension {
  return {
    id: "workbench",
    name: "Workbench & Desktop Bridge",
    version: "0.1.0",
    description:
      "Live Desktop Workbench viewport awareness, tab control, built-in Browser automation, and Design screenshot RPC.",

    setup(api: ExtensionApi) {
      const { runtime } = api;
      const hub = workbenchHubFor(runtime);

      api.registerService({
        start() {
          runtime.setMainTurnContextProvider(() => hub.buildMainTurnContextHint());
        },
        stop() {
          runtime.setMainTurnContextProvider(undefined);
          hub.close();
        },
      });

      api.registerTool(
        {
          name: "workbench_state",
          description:
            "Inspect the active Pitchfork Desktop client's live Workbench state (open/closed, side, active tab, open tabs, text/element selection, browser URL).",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {},
          },
        },
        () => hub.getActiveContext(),
      );

      api.registerTool(
        {
          name: "workbench_open",
          description:
            "Open or focus a tab (page, design, wiki, browser, status, ledger, settings) in the user's Pitchfork Desktop Workbench.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              tabKind: { type: "string" },
              tab_kind: { type: "string" },
              artifactId: { type: "string" },
              artifact_id: { type: "string" },
              path: { type: "string" },
              url: { type: "string" },
              title: { type: "string" },
              focus: { type: "boolean" },
            },
          },
        },
        (_claims, args) => {
          const tabKind = asOptionalString(pickArg(args, "tabKind", "tab_kind"));
          if (!tabKind) throw new Error("tabKind is required");
          const artifactId = asOptionalString(pickArg(args, "artifactId", "artifact_id"));
          const tabPath = asOptionalString(args["path"]);
          const url = asOptionalString(args["url"]);
          const title = asOptionalString(args["title"]);
          const focus = args["focus"] !== false;
          const command = {
            action: "open",
            tabKind,
            ...(artifactId !== undefined ? { artifactId } : {}),
            ...(tabPath !== undefined ? { path: tabPath } : {}),
            ...(url !== undefined ? { url } : {}),
            ...(title !== undefined ? { title } : {}),
            focus,
          };
          const res = hub.sendWorkbenchCommand(command);
          return { ...res, command };
        },
      );

      api.registerTool(
        {
          name: "workbench_focus",
          description:
            "Control Desktop Workbench focus, visibility, docking side (left/right), or active tab.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              side: { type: "string", enum: ["left", "right"] },
              open: { type: "boolean" },
              tabId: { type: "string" },
              tab_id: { type: "string" },
            },
          },
        },
        (_claims, args) => {
          const side =
            args["side"] === "left" || args["side"] === "right" ? args["side"] : undefined;
          const open = typeof args["open"] === "boolean" ? args["open"] : undefined;
          const tabId = asOptionalString(pickArg(args, "tabId", "tab_id"));
          const command = {
            action: "focus",
            ...(side !== undefined ? { side } : {}),
            ...(open !== undefined ? { open } : {}),
            ...(tabId !== undefined ? { tabId } : {}),
          };
          const res = hub.sendWorkbenchCommand(command);
          return { ...res, command };
        },
      );

      api.registerTool(
        {
          name: "browser_state",
          description:
            "Inspect the built-in Pitchfork Desktop browser state (current URL, title, loading status, back/forward history).",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {},
          },
        },
        () => hub.sendClientRpc("browser.state", {}),
      );

      api.registerTool(
        {
          name: "browser_navigate",
          description:
            "Navigate the built-in Pitchfork Desktop browser to a URL or run a navigation action (back, forward, reload), opening the Browser tab if needed.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              url: { type: "string" },
              action: { type: "string", enum: ["back", "forward", "reload"] },
            },
          },
        },
        async (_claims, args) => {
          const url = asOptionalString(args["url"]);
          const action =
            args["action"] === "back" || args["action"] === "forward" || args["action"] === "reload"
              ? args["action"]
              : undefined;
          if (!url && !action) {
            throw new Error("Specify either url or action ('back' | 'forward' | 'reload').");
          }
          const current = hub.getActiveContext();
          if (!current.state?.open || current.state.activeTab?.kind !== "browser") {
            hub.sendWorkbenchCommand({
              action: "open",
              tabKind: "browser",
              ...(url !== undefined ? { url } : {}),
              focus: true,
            });
          }
          return hub.sendClientRpc("browser.navigate", {
            ...(url !== undefined ? { url } : {}),
            ...(action !== undefined ? { action } : {}),
          });
        },
      );

      api.registerTool(
        {
          name: "browser_snapshot",
          description:
            "Read a structured snapshot of the built-in Desktop browser page (URL, title, readable text, and interactive element refs).",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              maxChars: { type: "integer", minimum: 100 },
              max_chars: { type: "integer", minimum: 100 },
            },
          },
        },
        (_claims, args) => {
          const rawMax = pickArg(args, "maxChars", "max_chars");
          const maxChars =
            typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
              ? Math.floor(rawMax)
              : undefined;
          return hub.sendClientRpc("browser.snapshot", maxChars !== undefined ? { maxChars } : {});
        },
      );

      api.registerTool(
        {
          name: "browser_click",
          description:
            "Click an element in the built-in Desktop browser by CSS selector, snapshot ref, or visible text.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              selector: { type: "string" },
              ref: { type: "string" },
              text: { type: "string" },
            },
          },
        },
        (_claims, args) => {
          const selector = asOptionalString(args["selector"]);
          const ref = asOptionalString(args["ref"]);
          const text = asOptionalString(args["text"]);
          if (!selector && !ref && !text) {
            throw new Error("Specify selector, ref, or text to click.");
          }
          return hub.sendClientRpc("browser.click", {
            ...(selector !== undefined ? { selector } : {}),
            ...(ref !== undefined ? { ref } : {}),
            ...(text !== undefined ? { text } : {}),
          });
        },
      );

      api.registerTool(
        {
          name: "browser_type",
          description:
            "Type text into an input in the built-in Desktop browser by selector or snapshot ref, with optional clear and submit.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["text"],
            properties: {
              selector: { type: "string" },
              ref: { type: "string" },
              text: { type: "string" },
              submit: { type: "boolean" },
              clear: { type: "boolean" },
            },
          },
        },
        (_claims, args) => {
          if (typeof args["text"] !== "string") throw new Error("text is required");
          const selector = asOptionalString(args["selector"]);
          const ref = asOptionalString(args["ref"]);
          return hub.sendClientRpc("browser.type", {
            ...(selector !== undefined ? { selector } : {}),
            ...(ref !== undefined ? { ref } : {}),
            text: args["text"],
            ...(typeof args["submit"] === "boolean" ? { submit: args["submit"] } : {}),
            ...(typeof args["clear"] === "boolean" ? { clear: args["clear"] } : {}),
          });
        },
      );

      api.registerTool(
        {
          name: "browser_eval",
          description:
            "Evaluate JavaScript inside the built-in Pitchfork Desktop browser webview and return the JSON result.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["script"],
            properties: {
              script: { type: "string" },
            },
          },
        },
        (_claims, args) => {
          const script = asOptionalString(args["script"]);
          if (!script) throw new Error("script is required");
          return hub.sendClientRpc("browser.eval", { script });
        },
      );

      api.registerTool(
        {
          name: "browser_screenshot",
          description:
            "Capture a PNG screenshot of the built-in Desktop browser, store it in Pitchfork's blob store, and return its blobHash, local path, and URL.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {},
          },
        },
        async () => {
          const raw = await hub.sendClientRpc("browser.screenshot", {});
          return storeScreenshotBlob(runtime, raw);
        },
      );

      api.registerTool(
        {
          name: "designs_screenshot",
          description:
            "Capture a PNG screenshot of a whiteboard/design currently open in Pitchfork Desktop, store it in blobs/, and return its blobHash, path, and URL.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
              designId: { type: "string" },
              design_id: { type: "string" },
            },
          },
        },
        async (_claims, args) => {
          const designId = asOptionalString(pickArg(args, "designId", "design_id"));
          if (!designId) throw new Error("designId is required");
          try {
            const raw = await hub.sendClientRpc("design.screenshot", { designId });
            return { ok: true, designId, ...storeScreenshotBlob(runtime, raw) };
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            return {
              ok: false,
              designId,
              error: `Could not capture screenshot for design '${designId}': ${detail}. Ensure Pitchfork Desktop is connected and has this design open (or call workbench_open with tabKind="design", artifactId="${designId}" first).`,
            };
          }
        },
      );
    },
  };
}
