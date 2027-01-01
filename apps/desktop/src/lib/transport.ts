// How requests reach fkd. The browser path uses fetch; inside the Tauri shell a
// failed fetch (no CORS on older daemons) retries through the native bridge.

export interface RawRequest {
  method: string;
  url: string;
  headers: [string, string][];
  /** Text bodies (JSON) travel as strings; binary uploads (audio, blobs) as bytes. */
  body?: string | Uint8Array;
  timeoutMs?: number;
  /**
   * Only safe (idempotent) requests may be retried through the native bridge after a
   * network failure. A POST whose response was lost may already have executed.
   */
  idempotent?: boolean;
  /** Set to "binary" when fetching images or opaque bytes through the browser transport. */
  responseType?: "text" | "binary";
  /** Optional caller abort signal (e.g. cancelled when all media cards unmount). */
  signal?: AbortSignal;
}

export interface RawResponse {
  status: number;
  contentType: string;
  body: string;
  bodyBase64?: string;
}

export interface Transport {
  request(req: RawRequest): Promise<RawResponse>;
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** Encodes bytes as base64 in 32 KiB slices so large recordings never blow the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export const fetchTransport: Transport = {
  async request(req) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? 20_000);
    const onExternalAbort = () => controller.abort(req.signal?.reason);
    if (req.signal) {
      if (req.signal.aborted) {
        clearTimeout(timer);
        controller.abort(req.signal.reason);
      } else {
        req.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    try {
      const res = await fetch(req.url, {
        method: req.method,
        headers: Object.fromEntries(req.headers),
        ...(req.body !== undefined ? { body: req.body as BodyInit } : {}),
        signal: controller.signal,
      });
      if (req.responseType === "binary") {
        const bytes = new Uint8Array(await res.arrayBuffer());
        const contentType = res.headers.get("content-type") ?? "";
        const body = res.status >= 400 ? new TextDecoder().decode(bytes) : "";
        return {
          status: res.status,
          contentType,
          body,
          ...(res.status < 400 && bytes.byteLength > 0 ? { bodyBase64: bytesToBase64(bytes) } : {}),
        };
      }
      return {
        status: res.status,
        contentType: res.headers.get("content-type") ?? "",
        body: await res.text(),
      };
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onExternalAbort);
    }
  },
};

export const tauriTransport: Transport = {
  async request(req) {
    const { invoke } = await import("@tauri-apps/api/core");
    const binary = req.body instanceof Uint8Array;
    return invoke<RawResponse>("fkd_http", {
      request: {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: binary ? null : ((req.body as string | undefined) ?? null),
        bodyBase64: binary ? bytesToBase64(req.body as Uint8Array) : null,
        timeoutMs: req.timeoutMs ?? 20_000,
      },
    });
  },
};

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * fetch first; on a network/CORS failure inside Tauri, use the native bridge from then on.
 * Non-idempotent writes are never silently replayed: the first failure switches future
 * calls to native but surfaces the error so the caller can decide.
 */
export function createAutoTransport(): Transport {
  let preferNative = false;
  return {
    async request(req) {
      if (preferNative) return tauriTransport.request(req);
      try {
        return await fetchTransport.request(req);
      } catch (error) {
        if (req.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) {
          throw error;
        }
        if (!isTauri() || !(error instanceof TypeError)) throw error;
        preferNative = true;
        const safe = req.idempotent ?? SAFE_METHODS.has(req.method.toUpperCase());
        if (!safe) throw error;
        return tauriTransport.request(req);
      }
    },
  };
}
