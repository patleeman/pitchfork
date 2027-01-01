import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { HostExecInput, HostExecResult, HostLiveEntry, HostSshEntry } from "@pitchfork/core";
import type { ExtensionHost, PitchforkRuntime } from "@pitchfork/runtime";
import type { PitchforkDaemonConfig } from "../config.js";
import type { HostSyncInput, HostSyncResult } from "../host-sync.js";
import type { SettingsStore } from "../settings.js";
import type { DesktopBundleService } from "./desktop-bundle.js";

export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`);
    this.name = "BodyTooLargeError";
  }
}

export class HttpApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HttpApiError";
  }
}

export function parseOptionalTurnIds(body: Record<string, unknown>): readonly string[] | undefined {
  if (!Object.hasOwn(body, "turnIds") || body["turnIds"] === undefined) return undefined;
  const raw = body["turnIds"];
  if (!Array.isArray(raw)) {
    throw new HttpApiError(
      400,
      "turnIds must be an array of non-empty strings",
      "INVALID_TURN_IDS",
    );
  }
  const turnIds: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new HttpApiError(
        400,
        "turnIds must be an array of non-empty strings",
        "INVALID_TURN_IDS",
      );
    }
    turnIds.push(item.trim());
  }
  return turnIds;
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

export async function readRawBody(
  req: IncomingMessage,
  maxBytes = 25 * 1024 * 1024,
): Promise<Buffer> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    throw new BodyTooLargeError(maxBytes);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      req.resume();
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 2 * 1024 * 1024,
): Promise<Record<string, unknown>> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume();
    throw new BodyTooLargeError(maxBytes);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      req.resume();
      throw new BodyTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpApiError(400, "Invalid JSON body", "INVALID_JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpApiError(400, "Expected JSON object body", "INVALID_JSON");
  }
  return parsed as Record<string, unknown>;
}

export async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    throw new BodyTooLargeError(maxBytes);
  }
  if (!res.body) {
    return "";
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new BodyTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(
    chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
  ).toString("utf8");
}

export function decodeStrictBase64(
  rawInput: string,
  options: {
    readonly maxDecodedBytes?: number;
    readonly allowDataUrl?: boolean;
    readonly fieldName?: string;
    readonly rejectEmpty?: boolean;
  } = {},
): { buffer: Buffer; detectedMimeType?: string } {
  const fieldName = options.fieldName ?? "payload";
  const rejectEmpty = options.rejectEmpty ?? true;
  let encoded = rawInput.trim();
  let detectedMimeType: string | undefined;
  if (options.allowDataUrl) {
    const dataUrlMatch = /^data:([^;,]+);base64,(.+)$/is.exec(encoded);
    if (dataUrlMatch) {
      detectedMimeType = dataUrlMatch[1]!.trim();
      encoded = dataUrlMatch[2]!;
    }
  }
  const compact = encoded.replace(/\s+/g, "");
  if (compact.length === 0) {
    if (rejectEmpty) {
      throw new HttpApiError(400, `Empty ${fieldName} payload`, "INVALID_BASE64");
    }
    return { buffer: Buffer.alloc(0), ...(detectedMimeType ? { detectedMimeType } : {}) };
  }
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new HttpApiError(400, `Invalid base64 encoding in ${fieldName}`, "INVALID_BASE64");
  }
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const decodedBytes = Math.floor((compact.length * 3) / 4) - padding;
  if (options.maxDecodedBytes !== undefined && decodedBytes > options.maxDecodedBytes) {
    throw new BodyTooLargeError(options.maxDecodedBytes);
  }
  const buffer = Buffer.from(compact, "base64");
  if (rejectEmpty && buffer.byteLength === 0) {
    throw new HttpApiError(400, `Empty decoded ${fieldName} payload`, "INVALID_BASE64");
  }
  if (options.maxDecodedBytes !== undefined && buffer.byteLength > options.maxDecodedBytes) {
    throw new BodyTooLargeError(options.maxDecodedBytes);
  }
  return {
    buffer,
    ...(detectedMimeType ? { detectedMimeType } : {}),
  };
}

export function decodeStrictBase64Audio(
  rawInput: string,
  maxDecodedBytes: number,
): { bytes: Uint8Array; detectedMimeType?: string } {
  const { buffer, detectedMimeType } = decodeStrictBase64(rawInput, {
    maxDecodedBytes,
    allowDataUrl: true,
    fieldName: "audioBase64",
    rejectEmpty: true,
  });
  return {
    bytes: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
    ...(detectedMimeType ? { detectedMimeType } : {}),
  };
}

export function mimeToExt(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (base) {
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "wav";
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/ogg":
    case "audio/opus":
      return "ogg";
    case "audio/mp4":
    case "audio/m4a":
    case "audio/x-m4a":
      return "m4a";
    case "audio/flac":
      return "flac";
    default:
      return "webm";
  }
}

export function sanitizeUploadFilename(name: string, fallbackExt: string): string {
  const base = path
    .basename(name)
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, 120);
  if (!base || base === "." || base === "..") {
    return `audio.${fallbackExt}`;
  }
  return base;
}

export interface DaemonRestartRequest {
  readonly whenIdle?: boolean;
  readonly waitForWorkers?: boolean;
  readonly delayMs?: number;
  readonly maxWaitMs?: number;
}

export interface DaemonRestartScheduleResult {
  readonly accepted: true;
  readonly status: "scheduled" | "already_scheduled";
  readonly whenIdle: boolean;
  readonly waitForWorkers: boolean;
  readonly delayMs: number;
  readonly maxWaitMs: number;
}

export interface DaemonRestartCancelResult {
  readonly ok: true;
  readonly cancelled: boolean;
  readonly previous: {
    readonly whenIdle: boolean;
    readonly waitForWorkers: boolean;
    readonly delayMs: number;
    readonly maxWaitMs: number;
  } | null;
}

export interface HostsPayload {
  readonly live: HostLiveEntry[];
  readonly ssh: HostSshEntry[];
}

export interface RouteContext {
  readonly config: PitchforkDaemonConfig;
  readonly runtime: PitchforkRuntime;
  readonly extensions: ExtensionHost;
  readonly settings: SettingsStore;
  readonly requestRestart: (req?: DaemonRestartRequest) => DaemonRestartScheduleResult;
  readonly cancelRestart: () => DaemonRestartCancelResult;
  readonly buildHostsPayload: () => HostsPayload;
  readonly hasShellHost: (hostName: string) => boolean;
  readonly execOnHost: (hostName: string, input: HostExecInput) => Promise<HostExecResult>;
  readonly syncOnHost: (hostName: string, input: HostSyncInput) => Promise<HostSyncResult>;
  readonly desktopBundle?: DesktopBundleService;
}
