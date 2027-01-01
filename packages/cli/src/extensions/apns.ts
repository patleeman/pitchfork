import crypto from "node:crypto";
import http2 from "node:http2";

export type ApnsEnvironment = "production" | "development" | "auto";

export interface ApnsChannelConfig {
  readonly keyPem: string;
  readonly keyId: string;
  readonly teamId: string;
  readonly bundleId: string;
  readonly deviceToken: string;
  readonly environment: ApnsEnvironment;
  /** When true (or unset for production/auto), retry alternate APNs host on 400 BadDeviceToken/DeviceTokenNotForTopic. */
  readonly autoFallback?: boolean;
}

export interface ApnsDeliveryResult {
  readonly ok: boolean;
  readonly status: number;
  readonly apnsId?: string;
  readonly reason?: string;
  readonly unregistered: boolean;
  readonly resolvedEnvironment?: "production" | "development";
  readonly retriedEnvironment?: boolean;
}

const APNS_PROD_ORIGIN = "https://api.push.apple.com";
const APNS_SANDBOX_ORIGIN = "https://api.sandbox.push.apple.com";

function apnsOriginFor(env: "production" | "development"): string {
  return env === "development" ? APNS_SANDBOX_ORIGIN : APNS_PROD_ORIGIN;
}

function normalizePem(value: string): string {
  const body = value
    .replace(/-----(BEGIN|END) [A-Z ]+-----/g, "")
    .replace(/\\n/g, "")
    .replace(/\s+/g, "");
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN PRIVATE KEY-----\n${lines.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

/** Validates an APNs `.p8` PKCS#8 private key without leaking key material in errors. */
export function validateApnsPrivateKey(keyPem: string): void {
  try {
    crypto.createPrivateKey(normalizePem(keyPem));
  } catch {
    throw new Error("Invalid APNs .p8 private key");
  }
}

/** Redacts a hex device token to its first 6 and last 6 characters. */
export function redactDeviceToken(token: string): string {
  const clean = token.trim();
  if (clean.length <= 12) return `${clean.slice(0, 2)}...${clean.slice(-2)}`;
  return `${clean.slice(0, 6)}...${clean.slice(-6)}`;
}

function shouldRetryAlternateHost(res: ApnsDeliveryResult): boolean {
  return (
    !res.ok &&
    res.status === 400 &&
    (res.reason === "BadDeviceToken" || res.reason === "DeviceTokenNotForTopic")
  );
}

/**
 * Builds an Apple APNs ES256 provider JWT (RFC 7519 / Apple HTTP/2 token-based auth).
 */
export function buildApnsProviderToken(
  config: Pick<ApnsChannelConfig, "keyPem" | "keyId" | "teamId">,
): string {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: config.keyId })).toString(
    "base64url",
  );
  const payload = Buffer.from(
    JSON.stringify({ iss: config.teamId, iat: Math.floor(Date.now() / 1000) }),
  ).toString("base64url");
  const unsigned = `${header}.${payload}`;
  const sig = crypto
    .sign("sha256", Buffer.from(unsigned, "utf8"), {
      key: crypto.createPrivateKey(normalizePem(config.keyPem)),
      dsaEncoding: "ieee-p1363",
    })
    .toString("base64url");
  return `${unsigned}.${sig}`;
}

async function sendApnsOnce(
  origin: string,
  config: ApnsChannelConfig,
  token: string,
  apsBody: string,
  payload: {
    readonly severity: "urgent" | "warn" | "info";
    readonly collapseId?: string;
  },
): Promise<ApnsDeliveryResult> {
  const collapseId = payload.collapseId
    ? Buffer.byteLength(payload.collapseId) <= 64
      ? payload.collapseId
      : crypto.createHash("sha256").update(payload.collapseId).digest("hex")
    : undefined;

  return new Promise<ApnsDeliveryResult>((resolve, reject) => {
    const client = http2.connect(origin);
    let settled = false;
    const finish = (res: ApnsDeliveryResult) => {
      if (settled) return;
      settled = true;
      try {
        client.close();
      } catch {
        // ignore
      }
      resolve(res);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        client.close();
      } catch {
        // ignore
      }
      reject(new Error("APNs HTTP/2 request timed out"));
    }, 10_000);

    client.on("error", (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });

    const req = client.request({
      ":method": "POST",
      ":path": `/3/device/${encodeURIComponent(config.deviceToken)}`,
      authorization: `bearer ${token}`,
      "apns-topic": config.bundleId,
      "apns-push-type": "alert",
      "apns-priority": payload.severity === "info" ? "5" : "10",
      ...(collapseId ? { "apns-collapse-id": collapseId } : {}),
      "content-type": "application/json",
    });

    let status = 0;
    let apnsId: string | undefined;
    const chunks: Buffer[] = [];

    req.on("response", (headers) => {
      status = Number(headers[":status"] ?? 0);
      const rawId = headers["apns-id"];
      if (typeof rawId === "string") apnsId = rawId;
    });
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      clearTimeout(timer);
      let reason: string | undefined;
      if (chunks.length > 0) {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { reason?: string };
          reason = parsed.reason;
        } catch {
          reason = Buffer.concat(chunks).toString("utf8").slice(0, 200);
        }
      }
      const unregistered =
        status === 410 || reason === "Unregistered" || reason === "BadDeviceToken";
      finish({
        ok: status >= 200 && status < 300,
        status,
        unregistered,
        ...(apnsId ? { apnsId } : {}),
        ...(reason ? { reason } : {}),
      });
    });
    req.on("error", (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      try {
        client.close();
      } catch {
        // ignore
      }
      reject(err);
    });
    req.end(apsBody);
  });
}

/**
 * Sends a direct native HTTP/2 Apple Push Notification (APNs) to an iOS or macOS device token.
 * When `auto` or fallback is enabled, retries against the alternate APNs host
 * (`api.push.apple.com` <-> `api.sandbox.push.apple.com`) on `400 BadDeviceToken` /
 * `DeviceTokenNotForTopic` so both TestFlight and Xcode debug builds work seamlessly.
 */
export async function sendApnsPush(
  config: ApnsChannelConfig,
  payload: {
    readonly title: string;
    readonly body: string;
    readonly severity: "urgent" | "warn" | "info";
    readonly collapseId?: string;
    readonly data?: Record<string, unknown>;
  },
  overrideOrigin?: string,
  alternateOrigin?: string,
): Promise<ApnsDeliveryResult> {
  const primaryEnv: "production" | "development" =
    config.environment === "development" ? "development" : "production";
  const altEnv: "production" | "development" =
    primaryEnv === "production" ? "development" : "production";
  const primaryOrigin = overrideOrigin ?? apnsOriginFor(primaryEnv);
  const allowFallback =
    config.environment === "auto" ||
    config.autoFallback === true ||
    (config.environment === "production" && config.autoFallback !== false);
  const altOrigin = allowFallback
    ? (alternateOrigin ?? (!overrideOrigin ? apnsOriginFor(altEnv) : undefined))
    : undefined;

  const token = buildApnsProviderToken(config);
  const apsBody = JSON.stringify({
    aps: {
      alert: { title: payload.title, body: payload.body },
      sound: "default",
      "interruption-level": payload.severity === "urgent" ? "time-sensitive" : "active",
    },
    ...(payload.data ?? {}),
  });

  const first = await sendApnsOnce(primaryOrigin, config, token, apsBody, payload);
  if (altOrigin && shouldRetryAlternateHost(first)) {
    const second = await sendApnsOnce(altOrigin, config, token, apsBody, payload);
    return {
      ...second,
      resolvedEnvironment: altEnv,
      retriedEnvironment: true,
    };
  }
  return {
    ...first,
    resolvedEnvironment: primaryEnv,
  };
}
