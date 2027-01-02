import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { ExtensionNetFetchInit, ExtensionNetFetchResponse } from "@pitchfork/core";

export const DEFAULT_NET_FETCH_TIMEOUT_MS = 15_000;
export const MAX_NET_FETCH_TIMEOUT_MS = 30_000;
export const DEFAULT_NET_FETCH_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_NET_FETCH_MAX_BYTES = 10 * 1024 * 1024;
export const MAX_NET_FETCH_REDIRECTS = 5;

/**
 * Synchronous pre-check for contributed HTTP MCP server URLs.
 * Enforces `https://` strictly (NO loopback bypass), rejects embedded credentials,
 * `localhost`/`.localhost`, metadata hosts, and any blocked private/loopback/reserved IP literals.
 */
export function validateContributedMcpServerUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid MCP server URL: '${rawUrl}'`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Contributed MCP server URL must use https://: '${rawUrl}'`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("MCP server URL must not contain embedded credentials");
  }
  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost")) {
    throw new Error(`Blocked private/loopback/metadata host in MCP server URL: '${hostname}'`);
  }
  if (net.isIP(hostname) !== 0 && isBlockedOutboundIp(hostname)) {
    throw new Error(`Blocked private/loopback/metadata IP in MCP server URL: '${hostname}'`);
  }
  return parsed;
}

export type McpRedirectProbeFn = (req: {
  readonly url: URL;
  readonly pinnedAddress: string;
  readonly pinnedFamily: number;
  readonly timeoutMs: number;
}) => Promise<{ readonly status: number; readonly location?: string }>;

/**
 * Default manual-redirect HEAD probe pinned directly to the already-validated DNS IP.
 * Never follows redirects automatically and never connects to an unvalidated address.
 */
function defaultMcpRedirectProbe(req: {
  readonly url: URL;
  readonly pinnedAddress: string;
  readonly pinnedFamily: number;
  readonly timeoutMs: number;
}): Promise<{ readonly status: number; readonly location?: string }> {
  const hostname = req.url.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, value?: { status: number; location?: string }) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value!);
    };
    const outReq = https.request(
      {
        protocol: req.url.protocol,
        hostname,
        servername: hostname,
        port: req.url.port ? Number(req.url.port) : 443,
        path: `${req.url.pathname}${req.url.search}`,
        method: "HEAD",
        headers: { Host: req.url.host, Connection: "close" },
        // Node 24 autoSelectFamily passes `{ all: true }` and expects an array callback.
        lookup: (_h, opts, cb) => {
          const wantAll = typeof opts === "object" && opts !== null && Boolean(opts.all);
          if (wantAll) {
            cb(null, [{ address: req.pinnedAddress, family: req.pinnedFamily }]);
          } else {
            cb(null, req.pinnedAddress, req.pinnedFamily);
          }
        },
        timeout: Math.max(100, req.timeoutMs),
      },
      (res) => {
        const rawLoc = res.headers["location"];
        const location = typeof rawLoc === "string" ? rawLoc : undefined;
        res.resume();
        finish(undefined, {
          status: res.statusCode ?? 0,
          ...(location ? { location } : {}),
        });
      },
    );
    outReq.on("timeout", () => {
      outReq.destroy(new Error(`Contributed MCP redirect probe timed out for '${req.url.host}'`));
    });
    outReq.on("error", (err) => {
      finish(err instanceof Error ? err : new Error(String(err)));
    });
    outReq.end();
  });
}

/**
 * Async DNS-resolved + manual redirect SSRF validator for contributed MCP server URLs.
 * Rejects non-HTTPS schemes, loopback, RFC1918, link-local, metadata, and any hostname
 * resolving to a blocked IP address (zero loopback bypass). ALWAYS validates redirect hops
 * using `redirectProbe` (defaulting to a pinned manual HEAD probe).
 */
export async function validateContributedMcpServerUrlAsync(
  rawUrl: string,
  options?: {
    readonly lookupFn?: OutboundLookupFn;
    readonly timeoutMs?: number;
    readonly maxRedirects?: number;
    readonly redirectProbe?: McpRedirectProbeFn;
  },
): Promise<{ readonly url: URL; readonly pinnedAddress: string; readonly pinnedFamily: number }> {
  const lookupFn: OutboundLookupFn =
    options?.lookupFn ?? ((hostname, opts) => dns.promises.lookup(hostname, opts));
  const redirectProbe: McpRedirectProbeFn = options?.redirectProbe ?? defaultMcpRedirectProbe;
  const deadlineMs = Date.now() + Math.min(options?.timeoutMs ?? 5_000, MAX_NET_FETCH_TIMEOUT_MS);
  const maxRedirects = Math.min(
    options?.maxRedirects ?? MAX_NET_FETCH_REDIRECTS,
    MAX_NET_FETCH_REDIRECTS,
  );

  let currentUrl = rawUrl;
  let lastValidated: {
    readonly url: URL;
    readonly pinnedAddress: string;
    readonly pinnedFamily: number;
  } | null = null;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    validateContributedMcpServerUrl(currentUrl);
    lastValidated = await resolveAndValidateUrl(currentUrl, lookupFn, deadlineMs, false);
    const remainingMs = Math.max(100, deadlineMs - Date.now());
    const probe = await withRemainingDeadline(
      redirectProbe({ ...lastValidated, timeoutMs: remainingMs }),
      deadlineMs,
      `mcp-redirect:${lastValidated.url.hostname}`,
    );
    if (probe.status < 300 || probe.status >= 400) {
      return lastValidated;
    }
    if (!probe.location?.trim()) {
      throw new Error(
        `Contributed MCP server returned redirect ${probe.status} without Location header`,
      );
    }
    if (hop === maxRedirects) {
      throw new Error(`Contributed MCP server exceeded maximum redirect limit (${maxRedirects})`);
    }
    currentUrl = new URL(probe.location, lastValidated.url).href;
  }
  return lastValidated!;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

function expandIpv6(raw: string): number[] | null {
  const clean =
    raw
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .split("%")[0] ?? "";
  if (!clean || !clean.includes(":")) return null;
  let head = clean;
  let mappedTail: number[] | null = null;
  const lastColon = clean.lastIndexOf(":");
  const maybeV4 = clean.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    const octets = maybeV4.split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    mappedTail = [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!];
    head =
      lastColon > 0 && clean[lastColon - 1] === ":"
        ? clean.slice(0, lastColon + 1)
        : clean.slice(0, lastColon);
  }
  const halves = head.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const parseGroup = (g: string): number | null => {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    return Number.parseInt(g, 16);
  };
  const leftNums = left.map(parseGroup);
  const rightNums = right.map(parseGroup);
  if (leftNums.some((n) => n === null) || rightNums.some((n) => n === null)) return null;
  const targetLen = mappedTail ? 6 : 8;
  const fillCount = targetLen - leftNums.length - rightNums.length;
  if (halves.length === 1 && fillCount !== 0) return null;
  if (fillCount < 0) return null;
  const out = [
    ...(leftNums as number[]),
    ...Array<number>(fillCount).fill(0),
    ...(rightNums as number[]),
    ...(mappedTail ?? []),
  ];
  return out.length === 8 ? out : null;
}

function isBlockedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT + Alibaba IMDS 100.100.100.200
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast + reserved (224.0.0.0/3)
  void d;
  return false;
}

/**
 * Returns true if `address` is a private, loopback, link-local, unspecified,
 * CGNAT, multicast, metadata, or IPv4-mapped/NAT64/6to4 internal address.
 */
export function isBlockedOutboundIp(address: string): boolean {
  const clean = address
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!clean) return true;
  if (BLOCKED_HOSTNAMES.has(clean) || clean.endsWith(".localhost")) return true;

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(clean);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    const c = Number(v4[3]);
    const d = Number(v4[4]);
    if ([a, b, c, d].some((n) => n < 0 || n > 255)) return true;
    return isBlockedIpv4Octets(a, b, c, d);
  }

  const groups = expandIpv6(clean);
  if (groups) {
    const allZero = groups.every((g) => g === 0);
    if (allZero) return true; // ::
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    if (isLoopback) return true; // ::1
    const g0 = groups[0]!;
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local (incl. fd00:ec2::254)
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    // ::ffff:0:0/96 IPv4-mapped
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      const hi = groups[6]!;
      const lo = groups[7]!;
      return isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
    // 64:ff9b::/96 NAT64 well-known prefix
    if (g0 === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
      const hi = groups[6]!;
      const lo = groups[7]!;
      return isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
    // 2002::/16 6to4
    if (g0 === 0x2002) {
      const hi = groups[1]!;
      const lo = groups[2]!;
      return isBlockedIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
    return false;
  }

  return false;
}

export type OutboundLookupFn = (
  hostname: string,
  options: { readonly all: true },
) => Promise<readonly { readonly address: string; readonly family: number }[]>;

export interface SafeOutboundFetchOptions {
  readonly lookupFn?: OutboundLookupFn;
  readonly maxRedirects?: number;
  readonly defaultTimeoutMs?: number;
  readonly defaultMaxBytes?: number;
  /** Test-only override to allow loopback HTTP servers when exercising real Node 24 transport. */
  readonly allowLoopbackForTest?: boolean;
  /** Optional raw transport override used strictly by unit tests. */
  readonly sendPinnedRequest?: (req: {
    readonly url: URL;
    readonly pinnedAddress: string;
    readonly pinnedFamily: number;
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string;
    readonly timeoutMs: number;
    readonly maxBytes: number;
  }) => Promise<ExtensionNetFetchResponse>;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const CROSS_ORIGIN_SENSITIVE_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-auth-token",
]);

function isLoopbackIp(address: string): boolean {
  const clean = address
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return clean === "127.0.0.1" || clean === "::1";
}

function withRemainingDeadline<T>(
  promise: Promise<T>,
  deadlineMs: number,
  label: string,
): Promise<T> {
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) {
    return Promise.reject(new Error(`Outbound request timed out (${label})`));
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Outbound request timed out (${label})`)),
        remaining,
      );
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function resolveAndValidateUrl(
  rawUrl: string,
  lookupFn: OutboundLookupFn,
  deadlineMs: number,
  allowLoopbackForTest: boolean,
): Promise<{ readonly url: URL; readonly pinnedAddress: string; readonly pinnedFamily: number }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: '${rawUrl}'`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Blocked outbound URL scheme '${parsed.protocol}' (only http/https allowed)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Outbound URLs with embedded credentials are not allowed");
  }
  const cleanHost = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  const loopbackHostAllowed =
    allowLoopbackForTest && (cleanHost === "localhost" || isLoopbackIp(cleanHost));
  if (
    !cleanHost ||
    (!loopbackHostAllowed && (BLOCKED_HOSTNAMES.has(cleanHost) || cleanHost.endsWith(".localhost")))
  ) {
    throw new Error(`Blocked outbound destination host '${cleanHost}'`);
  }
  const ipFamily = net.isIP(cleanHost);
  if (ipFamily !== 0) {
    if (isBlockedOutboundIp(cleanHost) && !(allowLoopbackForTest && isLoopbackIp(cleanHost))) {
      throw new Error(`Blocked outbound IP address '${cleanHost}'`);
    }
    return { url: parsed, pinnedAddress: cleanHost, pinnedFamily: ipFamily };
  }
  const records = await withRemainingDeadline(
    lookupFn(cleanHost, { all: true }),
    deadlineMs,
    `dns:${cleanHost}`,
  );
  if (records.length === 0) {
    throw new Error(`Could not resolve outbound host '${cleanHost}'`);
  }
  for (const rec of records) {
    if (isBlockedOutboundIp(rec.address) && !(allowLoopbackForTest && isLoopbackIp(rec.address))) {
      throw new Error(
        `Blocked outbound destination '${cleanHost}' (resolved to forbidden address '${rec.address}')`,
      );
    }
  }
  const first = records[0]!;
  return { url: parsed, pinnedAddress: first.address, pinnedFamily: first.family };
}

function sendNodePinnedRequest(params: {
  readonly url: URL;
  readonly pinnedAddress: string;
  readonly pinnedFamily: number;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}): Promise<ExtensionNetFetchResponse> {
  const isHttps = params.url.protocol === "https:";
  const transport = isHttps ? https : http;
  const hostname = params.url.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const clearDeadline = () => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
    };
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      reject(err);
    };
    const req = transport.request(
      {
        hostname,
        port: params.url.port ? Number(params.url.port) : isHttps ? 443 : 80,
        path: `${params.url.pathname}${params.url.search}`,
        method: params.method,
        headers: {
          ...params.headers,
          Host: params.url.host,
        },
        ...(isHttps ? { servername: hostname } : {}),
        // Node 24 autoSelectFamily passes `{ all: true }` and expects an array callback.
        lookup: (_host, opts, cb) => {
          const wantAll = typeof opts === "object" && opts !== null && Boolean(opts.all);
          if (wantAll) {
            cb(null, [{ address: params.pinnedAddress, family: params.pinnedFamily }]);
          } else {
            cb(null, params.pinnedAddress, params.pinnedFamily);
          }
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let overflow = false;
        res.on("data", (chunk: Buffer) => {
          if (overflow) return;
          total += chunk.byteLength;
          if (total > params.maxBytes) {
            overflow = true;
            res.destroy();
            req.destroy();
            finishErr(
              new Error(`Outbound response exceeded maxBytes limit (${params.maxBytes} bytes)`),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled || overflow) return;
          settled = true;
          clearDeadline();
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") headers[k.toLowerCase()] = v;
            else if (Array.isArray(v)) headers[k.toLowerCase()] = v.join(", ");
          }
          const status = res.statusCode ?? 0;
          resolve({
            ok: status >= 200 && status < 300,
            status,
            statusText: res.statusMessage ?? "",
            url: params.url.toString(),
            headers,
            body: Buffer.concat(chunks, total).toString("utf8"),
            truncated: false,
          });
        });
        res.on("error", (err) => finishErr(err));
      },
    );
    // Wall-clock deadline covers connect, headers, and full response body streaming.
    deadlineTimer = setTimeout(() => {
      const timeoutErr = new Error(`Outbound request timed out after ${params.timeoutMs}ms`);
      req.destroy(timeoutErr);
      finishErr(timeoutErr);
    }, params.timeoutMs);
    deadlineTimer.unref?.();
    req.on("error", (err) => finishErr(err));
    if (params.body !== undefined && params.method !== "GET" && params.method !== "HEAD") {
      req.write(params.body);
    }
    req.end();
  });
}

export function createSafeOutboundFetch(options: SafeOutboundFetchOptions = {}) {
  const lookupFn: OutboundLookupFn =
    options.lookupFn ?? ((hostname, opts) => dns.promises.lookup(hostname, opts));
  const maxRedirects = options.maxRedirects ?? MAX_NET_FETCH_REDIRECTS;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_NET_FETCH_TIMEOUT_MS;
  const defaultMaxBytes = options.defaultMaxBytes ?? DEFAULT_NET_FETCH_MAX_BYTES;
  const allowLoopbackForTest = options.allowLoopbackForTest === true;
  const sender = options.sendPinnedRequest ?? sendNodePinnedRequest;

  return async function safeOutboundFetch(
    rawUrl: string,
    init: ExtensionNetFetchInit = {},
  ): Promise<ExtensionNetFetchResponse> {
    let method = (init.method ?? "GET").toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      throw new Error(`Unsupported HTTP method '${method}'`);
    }
    const rawTimeout = init.timeoutMs ?? defaultTimeoutMs;
    if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
      throw new Error("timeoutMs must be a positive finite number");
    }
    const rawMaxBytes = init.maxBytes ?? defaultMaxBytes;
    if (typeof rawMaxBytes !== "number" || !Number.isFinite(rawMaxBytes) || rawMaxBytes <= 0) {
      throw new Error("maxBytes must be a positive finite number");
    }
    const totalTimeoutMs = Math.min(rawTimeout, MAX_NET_FETCH_TIMEOUT_MS);
    const maxBytes = Math.min(Math.floor(rawMaxBytes), MAX_NET_FETCH_MAX_BYTES);
    const deadlineMs = Date.now() + totalTimeoutMs;

    let headers: Record<string, string> = {};
    if (init.headers) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (
          typeof k === "string" &&
          typeof v === "string" &&
          !/[\r\n]/.test(k) &&
          !/[\r\n]/.test(v)
        ) {
          const lk = k.toLowerCase();
          if (lk === "host" || lk === "content-length") continue;
          headers[k] = v;
        }
      }
    }
    let body = init.body;
    let currentUrl = rawUrl;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const target = await resolveAndValidateUrl(
        currentUrl,
        lookupFn,
        deadlineMs,
        allowLoopbackForTest,
      );
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        throw new Error(`Outbound request timed out after ${totalTimeoutMs}ms`);
      }
      const res = await withRemainingDeadline(
        sender({
          url: target.url,
          pinnedAddress: target.pinnedAddress,
          pinnedFamily: target.pinnedFamily,
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
          timeoutMs: remainingMs,
          maxBytes,
        }),
        deadlineMs,
        target.url.hostname,
      );
      if (!REDIRECT_STATUSES.has(res.status)) {
        return res;
      }
      const location = res.headers.location;
      if (!location) {
        return res;
      }
      if (hop === maxRedirects) {
        throw new Error(`Outbound fetch exceeded maximum redirects (${maxRedirects})`);
      }
      const nextUrl = new URL(location, target.url);
      if (nextUrl.origin !== target.url.origin) {
        const cleaned: Record<string, string> = {};
        for (const [k, v] of Object.entries(headers)) {
          if (CROSS_ORIGIN_SENSITIVE_HEADERS.has(k.toLowerCase())) continue;
          cleaned[k] = v;
        }
        headers = cleaned;
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
      currentUrl = nextUrl.toString();
    }

    throw new Error(`Outbound fetch exceeded maximum redirects (${maxRedirects})`);
  };
}
