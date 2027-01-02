import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AttentionItem, ExtensionViewItem, ExtensionViewPayload } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension, PitchforkRuntime } from "@pitchfork/runtime";
import {
  type ApnsChannelConfig,
  type ApnsEnvironment,
  redactDeviceToken,
  sendApnsPush,
  validateApnsPrivateKey,
} from "./apns.js";

type NotifyChannelKind = "webhook" | "ntfy" | "pushover" | "apns" | "freedesktop";
type NotifySeverity = "urgent" | "warn" | "info";
type PushPlatform = "ios" | "macos";

/** Stored under a colon-prefixed key that sanitized channel IDs (`[a-z0-9_-]`) can never collide with. */
const APNS_PROVIDER_VAULT_KEY = "provider:apns";

export interface ApnsProviderConfig {
  readonly keyPem: string;
  readonly keyId: string;
  readonly teamId: string;
  readonly bundleId?: string;
  readonly sandbox?: boolean;
  readonly updatedAt: string;
}

export interface PushNotificationsExtensionOptions {
  readonly sendApns?: typeof sendApnsPush;
  /** Optional clock override for deterministic quiet-hours testing. */
  readonly now?: () => Date;
}

export interface PushSettingsConfig {
  readonly minSeverity: NotifySeverity;
  readonly webhookUrl: string;
  readonly command: string;
  readonly quietStart: string;
  readonly quietEnd: string;
  readonly cooldownSec: number;
  readonly bell: boolean;
}

function parseClockMinutes(hhmm: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/**
 * Checks whether local time `now` falls inside `[quietStart, quietEnd)`.
 * Supports both same-day windows (for example `13:00`..`14:30`) and overnight windows (`22:00`..`08:00`).
 */
export function isWithinQuietHours(now: Date, quietStart: string, quietEnd: string): boolean {
  const start = parseClockMinutes(quietStart);
  const end = parseClockMinutes(quietEnd);
  if (start === null || end === null || start === end) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return cur >= start && cur < end;
  }
  return cur >= start || cur < end;
}

const COMMAND_TIMEOUT_MS = 10_000;

interface ChannelRow {
  id: string;
  kind: NotifyChannelKind;
  target: string;
  token: string | null;
  min_severity: NotifySeverity;
  enabled: number;
  created_at: string;
}

interface DeviceRow {
  channel_id: string;
  device_token: string;
  platform: PushPlatform;
  bundle_id: string | null;
  sandbox: number | null;
  name: string | null;
  min_severity: NotifySeverity;
  created_at: string;
  updated_at: string;
}

interface LogRow {
  id: number;
  channel_id: string;
  severity: NotifySeverity;
  title: string;
  ok: number;
  error: string | null;
  created_at: string;
}

type VaultRecord = ApnsChannelConfig | ApnsProviderConfig;

const SEVERITY_RANK: Record<NotifySeverity, number> = {
  info: 0,
  warn: 1,
  urgent: 2,
};

interface DispatchPayload {
  readonly severity: NotifySeverity;
  readonly title: string;
  readonly body: string;
  readonly category?: string;
  readonly tag?: string;
  readonly url?: string;
  readonly data?: Record<string, unknown>;
  /** Approvals and `urgent: true` items break through quiet hours. */
  readonly overrideQuiet?: boolean;
}

function isProviderConfig(entry: VaultRecord | undefined): entry is ApnsProviderConfig {
  return Boolean(entry && typeof entry === "object" && !("deviceToken" in entry));
}

function isChannelConfig(entry: VaultRecord | undefined): entry is ApnsChannelConfig {
  return Boolean(entry && typeof entry === "object" && "deviceToken" in entry);
}

function normalizeHexToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^[0-9a-fA-F]+$/.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

function deviceChannelId(platform: PushPlatform, deviceToken: string): string {
  const digest = crypto.createHash("sha256").update(deviceToken).digest("hex").slice(0, 12);
  return `${platform}-${digest}`;
}

function resolveDeviceEnvironment(
  deviceSandbox: boolean | null,
  providerSandbox: boolean | undefined,
): { environment: ApnsEnvironment; autoFallback: boolean } {
  if (deviceSandbox === true) return { environment: "development", autoFallback: false };
  if (deviceSandbox === false) return { environment: "production", autoFallback: false };
  if (providerSandbox === true) return { environment: "development", autoFallback: false };
  if (providerSandbox === false) return { environment: "production", autoFallback: false };
  return { environment: "auto", autoFallback: true };
}

function parseOptionalSeverity(raw: unknown, fallback: NotifySeverity): NotifySeverity {
  return raw === "urgent" || raw === "warn" || raw === "info" ? raw : fallback;
}

export interface PushNotificationsController {
  dispatch(payload: {
    readonly severity: NotifySeverity;
    readonly title: string;
    readonly body: string;
    readonly category?: string;
    readonly tag?: string;
    readonly url?: string;
    readonly data?: Record<string, unknown>;
    readonly overrideQuiet?: boolean;
  }): Promise<{
    readonly sent: number;
    readonly failed: number;
    readonly channels: number;
    readonly skippedReason?: string;
  }>;
  getSettings(): PushSettingsConfig;
}

const pushControllers = new WeakMap<PitchforkRuntime, PushNotificationsController>();

export function pushNotificationsFor(
  runtime: PitchforkRuntime,
): PushNotificationsController | undefined {
  return pushControllers.get(runtime);
}

/**
 * Built-in `push-notifications` extension:
 * Delivers real push notifications with zero AppleScript hacks:
 * - Direct HTTP/2 APNs (`api.push.apple.com` / `api.sandbox.push.apple.com`) with ES256 provider tokens for native iOS/macOS apps.
 * - Real push relays (`ntfy`, `pushover`, JSON `webhook`) and native Linux freedesktop `notify-send`.
 */
export function createPushNotificationsExtension(
  options: PushNotificationsExtensionOptions = {},
): PitchforkExtension {
  const sendApns = options.sendApns ?? sendApnsPush;
  const nowFn = options.now ?? (() => new Date());

  return {
    id: "push-notifications",
    name: "Push Notifications",
    version: "0.3.0",
    description:
      "Single merged push layer: direct HTTP/2 APNs, ntfy, Pushover, webhooks, command, quiet hours, and cooldown.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("push-notifications");
      db.exec(`
        CREATE TABLE IF NOT EXISTS notify_channels (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          target TEXT NOT NULL,
          token TEXT,
          min_severity TEXT NOT NULL DEFAULT 'warn',
          enabled INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS push_devices (
          channel_id TEXT PRIMARY KEY,
          device_token TEXT NOT NULL UNIQUE,
          platform TEXT NOT NULL DEFAULT 'ios',
          bundle_id TEXT,
          sandbox INTEGER,
          name TEXT,
          min_severity TEXT NOT NULL DEFAULT 'info',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS notify_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          channel_id TEXT NOT NULL,
          severity TEXT NOT NULL,
          title TEXT NOT NULL,
          ok INTEGER NOT NULL,
          error TEXT,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS attention_push_delivery (
          attention_id TEXT NOT NULL,
          channel_id TEXT NOT NULL,
          state TEXT NOT NULL,
          attempted_at INTEGER NOT NULL,
          PRIMARY KEY (attention_id, channel_id)
        );

        DROP TABLE IF EXISTS inbox_push;
        DROP TABLE IF EXISTS inbox_push_delivery;
      `);

      api.settings.define(
        [
          {
            key: "minSeverity",
            label: "Minimum severity",
            description: "Lowest severity dispatched to push channels, webhooks, or commands.",
            type: "enum",
            enum: ["info", "warn", "urgent"],
            default: "info",
          },
          {
            key: "webhookUrl",
            label: "Webhook URL",
            description: "Optional HTTP(S) webhook URL for outgoing urgent notifications.",
            type: "string",
            default: "",
          },
          {
            key: "command",
            label: "Alert command",
            description:
              "Optional shell command invoked when a notification fires (host-only: edit settings.json directly; blocked from settings_set).",
            type: "string",
            default: "",
          },
          {
            key: "quietStart",
            label: "Quiet hours start",
            description: "Start of quiet window in 24-hour HH:MM format (non-urgent suppressed).",
            type: "string",
            default: "",
          },
          {
            key: "quietEnd",
            label: "Quiet hours end",
            description: "End of quiet window in 24-hour HH:MM format.",
            type: "string",
            default: "",
          },
          {
            key: "cooldownSec",
            label: "Cooldown (seconds)",
            description: "Minimum seconds between repeated non-urgent dispatches per category.",
            type: "integer",
            min: 0,
            max: 86_400,
            default: 30,
          },
          {
            key: "bell",
            label: "Terminal bell",
            description: "Ring terminal bell when an urgent notification arrives.",
            type: "boolean",
            default: true,
          },
        ],
        "Unified push notification, quiet-hours, cooldown, webhook, and command settings.",
      );
      api.settings.onChange(() => api.emitUpdate("main"));

      const lastDispatchedByCategory = new Map<string, number>();

      const getSettings = (): PushSettingsConfig => {
        const s = api.settings.get<Partial<PushSettingsConfig>>();
        const rawCooldown = Number(s.cooldownSec ?? 30);
        return {
          minSeverity: parseOptionalSeverity(s.minSeverity, "info"),
          webhookUrl: typeof s.webhookUrl === "string" ? s.webhookUrl.trim() : "",
          command: typeof s.command === "string" ? s.command.trim() : "",
          quietStart: typeof s.quietStart === "string" ? s.quietStart.trim() : "",
          quietEnd: typeof s.quietEnd === "string" ? s.quietEnd.trim() : "",
          cooldownSec:
            Number.isFinite(rawCooldown) && rawCooldown >= 0 ? Math.floor(rawCooldown) : 30,
          bell: s.bell !== false,
        };
      };

      const runExternalCommand = (cmd: string, payload: DispatchPayload): Promise<void> =>
        new Promise((resolve, reject) => {
          const proc = spawn("/bin/sh", ["-c", cmd], {
            detached: true,
            stdio: ["ignore", "ignore", "pipe"],
            env: {
              ...process.env,
              PITCHFORK_ALERT_SEVERITY: payload.severity,
              PITCHFORK_ALERT_CATEGORY: payload.category ?? "attention",
              PITCHFORK_ALERT_TITLE: payload.title,
              PITCHFORK_ALERT_BODY: payload.body,
            },
          });
          let stderr = "";
          let settled = false;
          proc.stderr?.on("data", (chunk: Buffer) => {
            if (stderr.length < 512) stderr += chunk.toString("utf8");
          });
          const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) reject(err);
            else resolve();
          };
          const timer = setTimeout(() => {
            try {
              if (proc.pid) process.kill(-proc.pid, "SIGKILL");
            } catch {
              try {
                proc.kill("SIGKILL");
              } catch {
                // ignore
              }
            }
            finish(new Error("command timeout"));
          }, COMMAND_TIMEOUT_MS);
          timer.unref?.();
          proc.on("error", (err) => finish(err));
          proc.on("close", (code) => {
            if (code === 0) finish();
            else
              finish(
                new Error(
                  `command exit ${code ?? -1}${stderr.trim() ? `: ${stderr.trim().slice(0, 80)}` : ""}`,
                ),
              );
          });
        });

      const apnsVaultPath = path.join(api.dataDir, "apns-keys.json");

      const readApnsVault = (): Record<string, VaultRecord> => {
        if (!fs.existsSync(apnsVaultPath)) return {};
        const parsed: unknown = JSON.parse(fs.readFileSync(apnsVaultPath, "utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Invalid APNs key vault");
        }
        return parsed as Record<string, VaultRecord>;
      };

      const writeApnsVault = (vault: Record<string, VaultRecord>): void => {
        const dir = path.dirname(apnsVaultPath);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.chmodSync(dir, 0o700);
        if (fs.existsSync(apnsVaultPath) && fs.lstatSync(apnsVaultPath).isSymbolicLink()) {
          throw new Error(`Refusing to write APNs key vault to symlink path: ${apnsVaultPath}`);
        }
        const nonce = crypto.randomBytes(8).toString("hex");
        const tmpPath = path.join(
          dir,
          `.${path.basename(apnsVaultPath)}.${process.pid}.${nonce}.tmp`,
        );
        const content = `${JSON.stringify(vault, null, 2)}\n`;
        let fd: number | undefined;
        try {
          fd = fs.openSync(tmpPath, "wx", 0o600);
          fs.writeFileSync(fd, content, { encoding: "utf8" });
          fs.fchmodSync(fd, 0o600);
          fs.closeSync(fd);
          fd = undefined;
          fs.renameSync(tmpPath, apnsVaultPath);
          fs.chmodSync(apnsVaultPath, 0o600);
        } catch (err) {
          if (fd !== undefined) {
            try {
              fs.closeSync(fd);
            } catch (closeErr) {
              if ((closeErr as NodeJS.ErrnoException)?.code !== "EBADF") {
                console.warn(
                  `[push-notifications] Failed closing temp vault fd for ${apnsVaultPath}: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`,
                );
              }
            }
          }
          try {
            fs.rmSync(tmpPath, { force: true });
          } catch (unlinkErr) {
            if ((unlinkErr as NodeJS.ErrnoException)?.code !== "ENOENT") {
              console.warn(
                `[push-notifications] Failed removing temp vault ${tmpPath}: ${unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr)}`,
              );
            }
          }
          throw err;
        }
      };

      const getProviderConfig = (
        vault: Record<string, VaultRecord>,
      ): ApnsProviderConfig | undefined => {
        const entry = vault[APNS_PROVIDER_VAULT_KEY];
        return isProviderConfig(entry) ? entry : undefined;
      };

      const getChannelConfig = (
        vault: Record<string, VaultRecord>,
        channelId: string,
      ): ApnsChannelConfig | undefined => {
        const entry = vault[channelId];
        return isChannelConfig(entry) ? entry : undefined;
      };

      const listChannels = (): ChannelRow[] =>
        db
          .prepare("SELECT * FROM notify_channels ORDER BY id ASC")
          .all() as unknown as ChannelRow[];

      const listDevices = (): DeviceRow[] =>
        db
          .prepare("SELECT * FROM push_devices ORDER BY updated_at DESC, channel_id ASC")
          .all() as unknown as DeviceRow[];

      const getDeviceByTokenOrId = (tokenOrId: string): DeviceRow | undefined =>
        db
          .prepare(
            "SELECT * FROM push_devices WHERE LOWER(device_token) = LOWER(?) OR channel_id = ?",
          )
          .get(tokenOrId, tokenOrId) as unknown as DeviceRow | undefined;

      const recordLog = (
        channelId: string,
        severity: NotifySeverity,
        title: string,
        ok: boolean,
        error?: string,
      ) => {
        db.prepare(
          "INSERT INTO notify_log (channel_id, severity, title, ok, error, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ).run(
          channelId,
          severity,
          title,
          ok ? 1 : 0,
          error ? error.slice(0, 300) : null,
          new Date().toISOString(),
        );
      };

      const deliverChannel = async (ch: ChannelRow, payload: DispatchPayload): Promise<void> => {
        if (ch.kind === "freedesktop") {
          if (process.platform !== "linux") {
            throw new Error(
              "freedesktop desktop notifications require Linux. On macOS or iOS, use direct APNs.",
            );
          }
          const urgency =
            payload.severity === "urgent"
              ? "critical"
              : payload.severity === "warn"
                ? "normal"
                : "low";
          await new Promise<void>((resolve, reject) => {
            execFile(
              "notify-send",
              ["--app-name=Pitchfork", `--urgency=${urgency}`, "--", payload.title, payload.body],
              { timeout: 5_000 },
              (err) => (err ? reject(err) : resolve()),
            );
          });
          return;
        }

        if (ch.kind === "apns") {
          const vault = readApnsVault();
          const cfg = getChannelConfig(vault, ch.id);
          if (!cfg) throw new Error(`APNs key config missing for channel '${ch.id}'`);
          const res = await sendApns(cfg, {
            title: payload.title,
            body: payload.body,
            severity: payload.severity,
            ...(payload.tag ? { collapseId: payload.tag } : {}),
            ...(payload.data ? { data: payload.data } : {}),
          });
          if (res.unregistered) {
            db.prepare("UPDATE notify_channels SET enabled = 0 WHERE id = ?").run(ch.id);
          }
          if (!res.ok) {
            throw new Error(`APNs HTTP ${res.status}${res.reason ? `: ${res.reason}` : ""}`);
          }
          return;
        }

        if (ch.kind === "ntfy") {
          const priority =
            payload.severity === "urgent" ? "5" : payload.severity === "warn" ? "4" : "3";
          const headers: Record<string, string> = {
            Title: Buffer.from(payload.title).toString("latin1"),
            Priority: priority,
            Tags: "pitchfork",
          };
          if (payload.url) headers["Click"] = payload.url;
          if (ch.token) headers["Authorization"] = `Bearer ${ch.token}`;
          const res = await fetch(ch.target, {
            method: "POST",
            headers,
            body: payload.body,
            signal: AbortSignal.timeout(8_000),
          });
          if (!res.ok) throw new Error(`ntfy HTTP ${res.status}`);
          return;
        }

        if (ch.kind === "pushover") {
          const [appToken, userKey] = (ch.token ?? "").split(":");
          if (!appToken || !userKey) {
            throw new Error("pushover token must be formatted as '<app_token>:<user_key>'");
          }
          const res = await fetch(ch.target || "https://api.pushover.net/1/messages.json", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              token: appToken,
              user: userKey,
              title: payload.title,
              message: payload.body,
              priority: payload.severity === "urgent" ? 1 : 0,
              ...(payload.url ? { url: payload.url } : {}),
            }),
            signal: AbortSignal.timeout(8_000),
          });
          if (!res.ok) throw new Error(`pushover HTTP ${res.status}`);
          return;
        }

        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (ch.token) headers["Authorization"] = `Bearer ${ch.token}`;
        const res = await fetch(ch.target, {
          method: "POST",
          headers,
          body: JSON.stringify({
            source: "pitchfork",
            ...(payload.data ? { data: payload.data } : {}),
            severity: payload.severity,
            title: payload.title,
            body: payload.body,
            text: `${payload.title}: ${payload.body}`,
            ...(payload.tag ? { tag: payload.tag } : {}),
            ...(payload.url ? { url: payload.url } : {}),
            timestamp: new Date().toISOString(),
          }),
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) throw new Error(`webhook HTTP ${res.status}`);
      };

      const claimDelivery = db.prepare(
        "INSERT OR IGNORE INTO attention_push_delivery (attention_id, channel_id, state, attempted_at) VALUES (?, ?, 'claimed', ?)",
      );
      const finishDelivery = db.prepare(
        "UPDATE attention_push_delivery SET state = ? WHERE attention_id = ? AND channel_id = ?",
      );

      const dispatch = async (
        payload: DispatchPayload,
        attentionId?: string,
      ): Promise<{
        sent: number;
        failed: number;
        channels: number;
        skippedReason?: string;
      }> => {
        const cfg = getSettings();
        const now = nowFn();
        // Approvals and urgent: true break through quiet hours and cooldown; warn/info respect both.
        const breakThrough = payload.overrideQuiet === true || payload.severity === "urgent";
        if (!breakThrough) {
          if (SEVERITY_RANK[payload.severity] < SEVERITY_RANK[cfg.minSeverity]) {
            return {
              sent: 0,
              failed: 0,
              channels: 0,
              skippedReason: `below-min(${cfg.minSeverity})`,
            };
          }
          if (isWithinQuietHours(now, cfg.quietStart, cfg.quietEnd)) {
            return {
              sent: 0,
              failed: 0,
              channels: 0,
              skippedReason: `quiet-hours(${cfg.quietStart}-${cfg.quietEnd})`,
            };
          }
          if (cfg.cooldownSec > 0) {
            const cat = payload.category ?? "attention";
            const prev = lastDispatchedByCategory.get(cat) ?? 0;
            if (now.getTime() - prev < cfg.cooldownSec * 1000) {
              return {
                sent: 0,
                failed: 0,
                channels: 0,
                skippedReason: `cooldown(${cfg.cooldownSec}s)`,
              };
            }
          }
        }

        const channels = listChannels().filter(
          (ch) =>
            ch.enabled === 1 && SEVERITY_RANK[payload.severity] >= SEVERITY_RANK[ch.min_severity],
        );

        let sent = 0;
        let failed = 0;
        let attemptedCount = channels.length;

        const attemptTarget = async (id: string, send: () => Promise<void>) => {
          if (attentionId) {
            const claimed = claimDelivery.run(attentionId, id, now.getTime());
            if (!claimed.changes) return;
          }
          try {
            await send();
            sent++;
            recordLog(id, payload.severity, payload.title, true);
            if (attentionId) finishDelivery.run("delivered", attentionId, id);
          } catch (error) {
            failed++;
            recordLog(
              id,
              payload.severity,
              payload.title,
              false,
              error instanceof Error ? error.message : String(error),
            );
            if (attentionId) finishDelivery.run("failed", attentionId, id);
          }
        };

        for (const ch of channels) {
          await attemptTarget(ch.id, () => deliverChannel(ch, payload));
        }

        if (cfg.webhookUrl) {
          attemptedCount++;
          await attemptTarget("settings:webhook", async () => {
            const res = await fetch(cfg.webhookUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                source: "pitchfork",
                severity: payload.severity,
                category: payload.category ?? "attention",
                title: payload.title,
                body: payload.body,
                ...(payload.data ? { data: payload.data } : {}),
                ...(payload.tag ? { tag: payload.tag } : {}),
                ...(payload.url ? { url: payload.url } : {}),
                timestamp: now.toISOString(),
              }),
              signal: AbortSignal.timeout(8_000),
            });
            if (!res.ok) throw new Error(`webhook HTTP ${res.status}`);
          });
        }

        if (cfg.command) {
          attemptedCount++;
          await attemptTarget("settings:command", () => runExternalCommand(cfg.command, payload));
        }

        if (sent > 0 && !breakThrough) {
          lastDispatchedByCategory.set(payload.category ?? "attention", now.getTime());
        }

        if (sent || failed) api.emitUpdate("main");
        return { sent, failed, channels: attemptedCount };
      };

      const pushAttentionItem = async (item: AttentionItem): Promise<void> => {
        if (!item.urgent && item.kind !== "approval") return;
        const tag = crypto.createHash("sha256").update(item.id).digest("base64url").slice(0, 32);
        await dispatch(
          {
            severity: "urgent",
            title: item.title.replace(/[\r\n]/g, " ").slice(0, 120),
            body: (item.body || item.title).slice(0, 500),
            category: item.source || item.kind,
            tag,
            overrideQuiet: true,
            data: {
              attentionId: item.id,
              kind: item.kind,
              source: item.source,
              ...(item.topicId ? { topicId: item.topicId } : {}),
            },
          },
          item.id,
        );
      };

      const pushController: PushNotificationsController = {
        dispatch: (payload) => dispatch(payload),
        getSettings,
      };
      pushControllers.set(api.runtime, pushController);
      api.registerService({
        start() {
          pushControllers.set(api.runtime, pushController);
          // Re-drive any open urgent items created before restart that were not yet delivered.
          const openUrgent = api.runtime.store.ledger
            .listAttentionItems({ status: "open" })
            .filter((item) => item.urgent || item.kind === "approval");
          for (const item of openUrgent) {
            void pushAttentionItem(item);
          }
        },
        stop() {
          if (pushControllers.get(api.runtime) === pushController) {
            pushControllers.delete(api.runtime);
          }
        },
      });

      api.onEvent((event) => {
        if (event.type === "attention_created" || event.type === "attention_updated") {
          if (event.item.status === "open") {
            void pushAttentionItem(event.item);
          }
        }
      });

      const addChannel = (input: {
        id: string;
        kind: NotifyChannelKind;
        target: string;
        token?: string;
        minSeverity?: NotifySeverity;
      }) => {
        const cleanId = input.id
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-");
        if (!cleanId) throw new Error("channel id is required");
        if (!["webhook", "ntfy", "pushover", "apns", "freedesktop"].includes(input.kind)) {
          throw new Error(
            `Invalid channel kind '${String(input.kind)}' (use webhook, ntfy, pushover, apns, or freedesktop)`,
          );
        }
        const sev: NotifySeverity =
          input.minSeverity === "urgent" || input.minSeverity === "info"
            ? input.minSeverity
            : "warn";
        db.prepare(
          `INSERT INTO notify_channels (id, kind, target, token, min_severity, enabled, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?)
           ON CONFLICT(id) DO UPDATE SET
             kind = excluded.kind,
             target = excluded.target,
             token = excluded.token,
             min_severity = excluded.min_severity,
             enabled = 1`,
        ).run(
          cleanId,
          input.kind,
          input.target.trim(),
          input.token?.trim() || null,
          sev,
          new Date().toISOString(),
        );
        api.emitUpdate("main");
        return cleanId;
      };

      const activateDeviceWithProvider = (
        device: DeviceRow,
        provider: ApnsProviderConfig,
        vault: Record<string, VaultRecord>,
      ): { active: boolean; bundleId?: string; environment?: ApnsEnvironment } => {
        const bundleId = device.bundle_id?.trim() || provider.bundleId?.trim() || "";
        if (!bundleId) {
          return { active: false };
        }
        const deviceSandbox = device.sandbox === 1 ? true : device.sandbox === 0 ? false : null;
        const { environment, autoFallback } = resolveDeviceEnvironment(
          deviceSandbox,
          provider.sandbox,
        );
        addChannel({
          id: device.channel_id,
          kind: "apns",
          target: `${bundleId} (${environment})`,
          minSeverity: device.min_severity,
        });
        vault[device.channel_id] = {
          keyPem: provider.keyPem,
          keyId: provider.keyId,
          teamId: provider.teamId,
          bundleId,
          deviceToken: device.device_token,
          environment,
          autoFallback,
        };
        return { active: true, bundleId, environment };
      };

      const setupApnsProvider = (input: {
        keyFile: string;
        keyId: string;
        teamId: string;
        bundleId?: string;
        sandbox?: boolean;
      }): { activated: number; pending: number; provider: Omit<ApnsProviderConfig, "keyPem"> } => {
        const keyPem = fs.readFileSync(path.resolve(input.keyFile), "utf8");
        validateApnsPrivateKey(keyPem);
        const keyId = input.keyId.trim();
        const teamId = input.teamId.trim();
        const bundleId = input.bundleId?.trim() || undefined;
        if (!keyId || !teamId) {
          throw new Error("apns-setup requires non-empty --key-id and --team-id");
        }
        const provider: ApnsProviderConfig = {
          keyPem,
          keyId,
          teamId,
          ...(bundleId ? { bundleId } : {}),
          ...(input.sandbox !== undefined ? { sandbox: input.sandbox } : {}),
          updatedAt: new Date().toISOString(),
        };
        const vault = readApnsVault();
        vault[APNS_PROVIDER_VAULT_KEY] = provider;

        let activated = 0;
        let pending = 0;
        for (const dev of listDevices()) {
          const res = activateDeviceWithProvider(dev, provider, vault);
          if (res.active) activated++;
          else pending++;
        }
        writeApnsVault(vault);
        api.emitUpdate("main");
        return {
          activated,
          pending,
          provider: {
            keyId: provider.keyId,
            teamId: provider.teamId,
            ...(provider.bundleId ? { bundleId: provider.bundleId } : {}),
            ...(provider.sandbox !== undefined ? { sandbox: provider.sandbox } : {}),
            updatedAt: provider.updatedAt,
          },
        };
      };

      const registerPushDevice = (payload: Record<string, unknown>) => {
        const normalizedToken = normalizeHexToken(payload["deviceToken"]);
        if (!normalizedToken) {
          return {
            ok: false,
            message: "deviceToken must be a non-empty hex string",
            data: { status: 400, error: "deviceToken must be a non-empty hex string" },
          };
        }
        const rawPlatform = payload["platform"];
        if (rawPlatform !== undefined && rawPlatform !== "ios" && rawPlatform !== "macos") {
          return {
            ok: false,
            message: "platform must be 'ios' or 'macos'",
            data: { status: 400, error: "platform must be 'ios' or 'macos'" },
          };
        }
        const platform: PushPlatform = rawPlatform === "macos" ? "macos" : "ios";
        const existing = db
          .prepare("SELECT * FROM push_devices WHERE LOWER(device_token) = ?")
          .get(normalizedToken) as unknown as DeviceRow | undefined;
        const channelId = existing?.channel_id ?? deviceChannelId(platform, normalizedToken);
        const rawBundle =
          typeof payload["bundleId"] === "string" ? payload["bundleId"].trim() : undefined;
        const bundleId = rawBundle ? rawBundle : (existing?.bundle_id ?? null);
        const rawSandbox = payload["sandbox"];
        const sandbox =
          typeof rawSandbox === "boolean" ? (rawSandbox ? 1 : 0) : (existing?.sandbox ?? null);
        const rawName = typeof payload["name"] === "string" ? payload["name"].trim() : undefined;
        const name = rawName ? rawName : (existing?.name ?? null);
        const minSeverity = parseOptionalSeverity(
          payload["minSeverity"],
          existing?.min_severity ?? "info",
        );
        const now = new Date().toISOString();

        db.prepare(
          `INSERT INTO push_devices
            (channel_id, device_token, platform, bundle_id, sandbox, name, min_severity, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(channel_id) DO UPDATE SET
             device_token = excluded.device_token,
             platform = excluded.platform,
             bundle_id = excluded.bundle_id,
             sandbox = excluded.sandbox,
             name = excluded.name,
             min_severity = excluded.min_severity,
             updated_at = excluded.updated_at`,
        ).run(channelId, normalizedToken, platform, bundleId, sandbox, name, minSeverity, now, now);

        const row = db
          .prepare("SELECT * FROM push_devices WHERE channel_id = ?")
          .get(channelId) as unknown as DeviceRow;
        const vault = readApnsVault();
        const provider = getProviderConfig(vault);
        const redacted = redactDeviceToken(normalizedToken);

        if (!provider) {
          api.emitUpdate("main");
          return {
            ok: true,
            refresh: true,
            data: {
              ok: true,
              registered: true,
              active: false,
              apnsConfigured: false,
              updated: Boolean(existing),
              channelId,
              token: redacted,
              platform,
              ...(bundleId ? { bundleId } : {}),
              message:
                "Device saved; run fk notify apns-setup on the host to enable APNs delivery.",
            },
          };
        }

        const activation = activateDeviceWithProvider(row, provider, vault);
        if (activation.active) {
          writeApnsVault(vault);
          api.emitUpdate("main");
          return {
            ok: true,
            refresh: true,
            data: {
              ok: true,
              registered: true,
              active: true,
              apnsConfigured: true,
              updated: Boolean(existing),
              channelId,
              token: redacted,
              platform,
              bundleId: activation.bundleId,
              environment: activation.environment,
            },
          };
        }

        api.emitUpdate("main");
        return {
          ok: true,
          refresh: true,
          data: {
            ok: true,
            registered: true,
            active: false,
            apnsConfigured: true,
            updated: Boolean(existing),
            channelId,
            token: redacted,
            platform,
            message:
              "Device saved; provide bundleId or configure a default --bundle in fk notify apns-setup to enable APNs delivery.",
          },
        };
      };

      const listPushDevicesPayload = () => {
        const vault = readApnsVault();
        const provider = getProviderConfig(vault);
        const channelsById = new Map(listChannels().map((ch) => [ch.id, ch]));
        const seenChannels = new Set<string>();
        const devices: Record<string, unknown>[] = [];

        for (const dev of listDevices()) {
          seenChannels.add(dev.channel_id);
          const ch = channelsById.get(dev.channel_id);
          const cfg = getChannelConfig(vault, dev.channel_id);
          devices.push({
            channelId: dev.channel_id,
            token: redactDeviceToken(dev.device_token),
            platform: dev.platform,
            bundleId: cfg?.bundleId ?? dev.bundle_id ?? provider?.bundleId ?? null,
            sandbox: dev.sandbox === 1 ? true : dev.sandbox === 0 ? false : null,
            environment: cfg?.environment ?? null,
            name: dev.name,
            minSeverity: dev.min_severity,
            active: Boolean(ch && cfg),
            enabled: ch ? ch.enabled === 1 : false,
            createdAt: dev.created_at,
            updatedAt: dev.updated_at,
          });
        }

        for (const ch of channelsById.values()) {
          if (ch.kind !== "apns" || seenChannels.has(ch.id)) continue;
          const cfg = getChannelConfig(vault, ch.id);
          if (!cfg) continue;
          devices.push({
            channelId: ch.id,
            token: redactDeviceToken(cfg.deviceToken),
            platform: "ios",
            bundleId: cfg.bundleId,
            sandbox:
              cfg.environment === "development"
                ? true
                : cfg.environment === "production"
                  ? false
                  : null,
            environment: cfg.environment,
            name: null,
            minSeverity: ch.min_severity,
            active: true,
            enabled: ch.enabled === 1,
            createdAt: ch.created_at,
            updatedAt: ch.created_at,
          });
        }

        return {
          ok: true,
          apnsConfigured: Boolean(provider),
          provider: provider
            ? {
                configured: true,
                keyId: provider.keyId,
                teamId: provider.teamId,
                bundleId: provider.bundleId ?? null,
                sandbox: provider.sandbox ?? null,
                updatedAt: provider.updatedAt,
              }
            : { configured: false },
          devices,
        };
      };

      const deletePushDevice = (rawTokenOrId: string) => {
        const needle = rawTokenOrId.trim();
        if (!needle) {
          return {
            ok: false,
            message: "device token is required",
            data: { status: 400, error: "device token is required" },
          };
        }
        const vault = readApnsVault();
        const matchIds = new Set<string>();
        let sampleToken: string | undefined;

        const dev = getDeviceByTokenOrId(needle);
        if (dev) {
          matchIds.add(dev.channel_id);
          sampleToken = dev.device_token;
        }
        const lowerNeedle = needle.toLowerCase();
        for (const [key, entry] of Object.entries(vault)) {
          if (key === APNS_PROVIDER_VAULT_KEY || !isChannelConfig(entry)) continue;
          if (key === needle || entry.deviceToken.toLowerCase() === lowerNeedle) {
            matchIds.add(key);
            sampleToken ??= entry.deviceToken;
          }
        }
        if (matchIds.size === 0) {
          return {
            ok: false,
            message: "Device not found",
            data: { status: 404, ok: false, error: "Device not found" },
          };
        }

        let vaultChanged = false;
        for (const id of matchIds) {
          db.prepare("DELETE FROM push_devices WHERE channel_id = ?").run(id);
          db.prepare("DELETE FROM notify_channels WHERE id = ?").run(id);
          if (Object.hasOwn(vault, id)) {
            delete vault[id];
            vaultChanged = true;
          }
        }
        if (vaultChanged) writeApnsVault(vault);
        api.emitUpdate("main");
        const ids = Array.from(matchIds);
        return {
          ok: true,
          refresh: true,
          data: {
            ok: true,
            deleted: true,
            channelId: ids[0],
            removed: ids.length,
            ...(sampleToken ? { token: redactDeviceToken(sampleToken) } : {}),
          },
        };
      };

      const testPushDevices = async (payload: Record<string, unknown>) => {
        const title =
          typeof payload["title"] === "string" && payload["title"].trim()
            ? payload["title"].trim()
            : "Pitchfork";
        const body =
          typeof payload["body"] === "string" && payload["body"].trim()
            ? payload["body"].trim()
            : "Push notifications are connected.";
        const severity = parseOptionalSeverity(payload["severity"], "info");
        const targetTokenRaw = payload["deviceToken"];
        const targetToken =
          typeof targetTokenRaw === "string" && targetTokenRaw.trim()
            ? normalizeHexToken(targetTokenRaw)
            : undefined;
        if (targetTokenRaw !== undefined && targetToken === null) {
          return {
            ok: false,
            message: "deviceToken must be a non-empty hex string",
            data: { status: 400, ok: false, error: "deviceToken must be a non-empty hex string" },
          };
        }

        const vault = readApnsVault();
        const provider = getProviderConfig(vault);
        let targets = listChannels().filter((ch) => ch.kind === "apns" && ch.enabled === 1);
        if (targetToken) {
          targets = targets.filter((ch) => {
            const cfg = getChannelConfig(vault, ch.id);
            return cfg?.deviceToken.toLowerCase() === targetToken;
          });
          if (targets.length === 0) {
            return {
              ok: false,
              message: "Device not found",
              data: {
                status: 404,
                ok: false,
                delivered: 0,
                results: [],
                error: "Device not found",
              },
            };
          }
        }

        if (targets.length === 0) {
          return {
            ok: true,
            data: {
              ok: false,
              delivered: 0,
              failed: 0,
              apnsConfigured: Boolean(provider),
              results: [],
              error: provider
                ? "No active APNs devices registered."
                : "APNs provider not configured. Run fk notify apns-setup on the host.",
            },
          };
        }

        let delivered = 0;
        const results: Record<string, unknown>[] = [];
        for (const ch of targets) {
          const cfg = getChannelConfig(vault, ch.id);
          if (!cfg) {
            results.push({
              channelId: ch.id,
              ok: false,
              status: 0,
              error: "APNs key config missing",
              unregistered: false,
            });
            recordLog(ch.id, severity, title, false, "APNs key config missing");
            continue;
          }
          const redacted = redactDeviceToken(cfg.deviceToken);
          try {
            const res = await sendApns(cfg, {
              title,
              body,
              severity,
              collapseId: "pitchfork_test",
            });
            if (res.unregistered) {
              db.prepare("UPDATE notify_channels SET enabled = 0 WHERE id = ?").run(ch.id);
            }
            if (res.ok) delivered++;
            recordLog(
              ch.id,
              severity,
              title,
              res.ok,
              res.ok ? undefined : `APNs HTTP ${res.status}${res.reason ? `: ${res.reason}` : ""}`,
            );
            results.push({
              channelId: ch.id,
              token: redacted,
              ok: res.ok,
              status: res.status,
              unregistered: res.unregistered,
              ...(res.apnsId ? { apnsId: res.apnsId } : {}),
              ...(res.reason ? { reason: res.reason } : {}),
              ...(res.resolvedEnvironment ? { environment: res.resolvedEnvironment } : {}),
              ...(res.retriedEnvironment ? { retriedEnvironment: true } : {}),
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            recordLog(ch.id, severity, title, false, msg);
            results.push({
              channelId: ch.id,
              token: redacted,
              ok: false,
              status: 0,
              error: msg,
              unregistered: false,
            });
          }
        }
        api.emitUpdate("main");
        return {
          ok: true,
          refresh: true,
          data: {
            ok: delivered > 0,
            delivered,
            failed: results.length - delivered,
            results,
          },
        };
      };

      const addApnsDevice = (input: {
        id: string;
        keyFile: string;
        keyId: string;
        teamId: string;
        bundleId: string;
        deviceToken: string;
        environment?: "production" | "development";
        minSeverity?: NotifySeverity;
      }) => {
        const keyPem = fs.readFileSync(path.resolve(input.keyFile), "utf8");
        const cleanId = addChannel({
          id: input.id,
          kind: "apns",
          target: `${input.bundleId} (${input.environment ?? "production"})`,
          ...(input.minSeverity ? { minSeverity: input.minSeverity } : {}),
        });
        const vault = readApnsVault();
        vault[cleanId] = {
          keyPem,
          keyId: input.keyId.trim(),
          teamId: input.teamId.trim(),
          bundleId: input.bundleId.trim(),
          deviceToken: input.deviceToken.trim(),
          environment: input.environment === "development" ? "development" : "production",
        };
        writeApnsVault(vault);
        return cleanId;
      };

      api.registerTool(
        {
          name: "notify_send",
          description:
            "Send a push notification across all configured APNs, ntfy, Pushover, webhook, or Linux freedesktop channels.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["title", "body"],
            properties: {
              title: { type: "string" },
              body: { type: "string" },
              severity: { type: "string", enum: ["urgent", "warn", "info"] },
              url: { type: "string" },
            },
          },
        },
        async (_claims, args) => {
          const title = String(args["title"] ?? "").trim();
          const body = String(args["body"] ?? "").trim();
          const rawSev = String(args["severity"] ?? "info");
          const severity: NotifySeverity =
            rawSev === "urgent" || rawSev === "warn" ? rawSev : "info";
          const url =
            typeof args["url"] === "string" && args["url"].trim() ? args["url"].trim() : undefined;
          return dispatch({ severity, title, body, ...(url ? { url } : {}) });
        },
      );

      api.registerView(
        {
          id: "main",
          title: "Push Notifications",
          description: "Direct HTTP/2 APNs, ntfy, Pushover, and webhook channels",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const channels = listChannels();
          const recent = db
            .prepare("SELECT * FROM notify_log ORDER BY id DESC LIMIT 20")
            .all() as unknown as LogRow[];

          const items: ExtensionViewItem[] = [
            ...channels.map((ch) => ({
              id: ch.id,
              label: `${ch.id} (${ch.kind})`,
              badge: ch.enabled ? `>=${ch.min_severity}` : "disabled",
              description: ch.target || "native linux",
              detailMarkdown: [
                `## Channel: ${ch.id}`,
                `- Kind: \`${ch.kind}\``,
                `- Target: \`${ch.target || "(native linux)"}\``,
                `- Min severity: \`${ch.min_severity}\``,
                `- Enabled: \`${ch.enabled === 1}\``,
                "",
                "### Recent deliveries",
                ...recent
                  .filter((r) => r.channel_id === ch.id)
                  .slice(0, 8)
                  .map(
                    (r) =>
                      `- ${r.ok ? "OK" : "ERR"} [${r.severity}] ${r.title}${r.error ? ` — ${r.error}` : ""}`,
                  ),
              ].join("\n"),
              actions: [
                {
                  id: "test",
                  label: "Send Test",
                  key: "t",
                  style: "primary" as const,
                  payload: { id: ch.id },
                },
                {
                  id: "toggle",
                  label: ch.enabled ? "Disable" : "Enable",
                  key: "e",
                  payload: { id: ch.id, enabled: ch.enabled !== 1 },
                },
                {
                  id: "delete",
                  label: "Delete",
                  key: "d",
                  style: "danger" as const,
                  confirm: `Delete notification channel '${ch.id}'?`,
                  payload: { id: ch.id },
                },
              ],
            })),
          ];

          return {
            kind: "list_detail",
            title: "Push Notifications",
            summary: `${channels.filter((c) => c.enabled === 1).length} channel(s) active`,
            emptyMessage: "Press [n] to add a notification channel.",
            items,
            globalActions: [
              {
                id: "add",
                label: "Add Channel",
                key: "n",
                style: "primary",
                fields: [
                  {
                    name: "id",
                    label: "Channel ID",
                    kind: "text",
                    required: true,
                    placeholder: "phone",
                  },
                  {
                    name: "kind",
                    label: "Kind",
                    kind: "select",
                    options: ["ntfy", "pushover", "webhook", "freedesktop"],
                    defaultValue: "ntfy",
                  },
                  {
                    name: "target",
                    label: "URL / endpoint",
                    kind: "text",
                    placeholder: "https://ntfy.sh/my-topic",
                  },
                  { name: "token", label: "Token (optional)", kind: "secret" },
                  {
                    name: "minSeverity",
                    label: "Min severity",
                    kind: "select",
                    options: ["urgent", "warn", "info"],
                    defaultValue: "warn",
                  },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("add", (payload) => {
        const id = addChannel({
          id: String(payload["id"] ?? ""),
          kind: String(payload["kind"] ?? "webhook") as NotifyChannelKind,
          target: String(payload["target"] ?? ""),
          ...(typeof payload["token"] === "string" && payload["token"]
            ? { token: payload["token"] }
            : {}),
          minSeverity: String(payload["minSeverity"] ?? "warn") as NotifySeverity,
        });
        return { ok: true, message: `Added notification channel '${id}'.`, refresh: true };
      });

      api.registerAction("toggle", (payload) => {
        const id = String(payload["id"] ?? "");
        const enabled = payload["enabled"] === true ? 1 : 0;
        db.prepare("UPDATE notify_channels SET enabled = ? WHERE id = ?").run(enabled, id);
        api.emitUpdate("main");
        return {
          ok: true,
          message: `${enabled ? "Enabled" : "Disabled"} channel '${id}'.`,
          refresh: true,
        };
      });

      api.registerAction("delete", (payload) => {
        const id = String(payload["id"] ?? "");
        db.prepare("DELETE FROM notify_channels WHERE id = ?").run(id);
        db.prepare("DELETE FROM push_devices WHERE channel_id = ?").run(id);
        const vault = readApnsVault();
        if (id !== APNS_PROVIDER_VAULT_KEY && Object.hasOwn(vault, id)) {
          delete vault[id];
          writeApnsVault(vault);
        }
        api.emitUpdate("main");
        return { ok: true, message: `Deleted channel '${id}'.`, refresh: true };
      });

      api.registerAction("device_register", (payload) => registerPushDevice(payload));
      api.registerAction("device_list", () => ({ ok: true, data: listPushDevicesPayload() }));
      api.registerAction("device_delete", (payload) =>
        deletePushDevice(String(payload["token"] ?? "")),
      );
      api.registerAction("device_test", (payload) => testPushDevices(payload));

      api.registerAction("test", async (payload) => {
        const id = String(payload["id"] ?? "");
        const ch = db.prepare("SELECT * FROM notify_channels WHERE id = ?").get(id) as
          | ChannelRow
          | undefined;
        if (!ch) return { ok: false, message: `Channel '${id}' not found` };
        try {
          await deliverChannel(ch, {
            severity: "urgent",
            title: "Pitchfork test notification",
            body: `Test delivery via channel '${ch.id}' (${ch.kind}).`,
            tag: "pitchfork_test",
          });
          return { ok: true, message: `Delivered test notification to '${ch.id}'.`, refresh: true };
        } catch (err) {
          return {
            ok: false,
            message: err instanceof Error ? err.message : String(err),
            refresh: true,
          };
        }
      });

      api.registerCommand(
        {
          name: "notify",
          description:
            "Manage direct APNs, ntfy, Pushover, webhook, and Linux freedesktop notifications",
          usage:
            "fk notify [list | add <id> <ntfy|pushover|webhook|freedesktop> [target] [--token T] [--min urgent|warn|info] | apns-setup --key <file.p8> --key-id K --team-id T [--bundle B] [--sandbox] | apns-status | apns-add <id> --key <file.p8> --key-id K --team-id T --bundle B --device D [--sandbox] | test <id> | remove <id>]",
        },
        async (args) => {
          const sub = args[0] ?? "list";
          if (sub === "add" && args[1] && args[2]) {
            const id = args[1]!;
            const kind = args[2]! as NotifyChannelKind;
            const target = args[3] && !args[3]!.startsWith("--") ? args[3]! : "";
            let token: string | undefined;
            let minSeverity: NotifySeverity = "warn";
            for (let i = target ? 4 : 3; i < args.length; i++) {
              if (args[i] === "--token" && args[i + 1]) token = args[++i];
              else if (args[i] === "--min" && args[i + 1])
                minSeverity = args[++i] as NotifySeverity;
            }
            const clean = addChannel({
              id,
              kind,
              target,
              ...(token ? { token } : {}),
              minSeverity,
            });
            return { ok: true, output: `Added channel '${clean}' (${kind}).` };
          }
          if (sub === "apns-setup") {
            let keyFile = "";
            let keyId = "";
            let teamId = "";
            let bundleId: string | undefined;
            let sandbox: boolean | undefined;
            for (let i = 1; i < args.length; i++) {
              const a = args[i]!;
              if (a === "--key" && args[i + 1]) keyFile = args[++i]!;
              else if (a === "--key-id" && args[i + 1]) keyId = args[++i]!;
              else if (a === "--team-id" && args[i + 1]) teamId = args[++i]!;
              else if (a === "--bundle" && args[i + 1]) bundleId = args[++i]!;
              else if (a === "--sandbox") sandbox = true;
            }
            if (!keyFile || !keyId || !teamId) {
              throw new Error("apns-setup requires --key, --key-id, and --team-id");
            }
            const res = setupApnsProvider({
              keyFile,
              keyId,
              teamId,
              ...(bundleId ? { bundleId } : {}),
              ...(sandbox !== undefined ? { sandbox } : {}),
            });
            const details = [
              `key ${res.provider.keyId}`,
              `team ${res.provider.teamId}`,
              ...(res.provider.bundleId ? [`bundle ${res.provider.bundleId}`] : []),
              ...(res.provider.sandbox ? ["sandbox"] : ["auto"]),
            ].join(", ");
            const pendingNote =
              res.pending > 0 ? ` ${res.pending} device(s) still need bundleId.` : "";
            return {
              ok: true,
              output: `Configured APNs provider (${details}). Activated ${res.activated} device(s).${pendingNote}`,
            };
          }
          if (sub === "apns-status") {
            const info = listPushDevicesPayload();
            if (!info.apnsConfigured) {
              return {
                ok: true,
                output: `APNs provider not configured. ${info.devices.length} registered device(s). Run fk notify apns-setup.`,
              };
            }
            const p = info.provider as {
              keyId: string;
              teamId: string;
              bundleId: string | null;
              sandbox: boolean | null;
            };
            const envLabel =
              p.sandbox === true ? "sandbox" : p.sandbox === false ? "production" : "auto";
            return {
              ok: true,
              output: `APNs configured (key ${p.keyId}, team ${p.teamId}, bundle ${p.bundleId ?? "none"}, env ${envLabel}). ${info.devices.length} device(s).`,
            };
          }
          if (sub === "apns-add" && args[1]) {
            const id = args[1]!;
            let keyFile = "";
            let keyId = "";
            let teamId = "";
            let bundleId = "";
            let deviceToken = "";
            let environment: "production" | "development" = "production";
            for (let i = 2; i < args.length; i++) {
              const a = args[i]!;
              if (a === "--key" && args[i + 1]) keyFile = args[++i]!;
              else if (a === "--key-id" && args[i + 1]) keyId = args[++i]!;
              else if (a === "--team-id" && args[i + 1]) teamId = args[++i]!;
              else if (a === "--bundle" && args[i + 1]) bundleId = args[++i]!;
              else if (a === "--device" && args[i + 1]) deviceToken = args[++i]!;
              else if (a === "--sandbox") environment = "development";
            }
            if (!keyFile || !keyId || !teamId || !bundleId || !deviceToken) {
              throw new Error(
                "apns-add requires --key, --key-id, --team-id, --bundle, and --device",
              );
            }
            const clean = addApnsDevice({
              id,
              keyFile,
              keyId,
              teamId,
              bundleId,
              deviceToken,
              environment,
            });
            return { ok: true, output: `Added APNs device channel '${clean}' (${environment}).` };
          }
          if (sub === "remove" && args[1]) {
            const target = args[1]!;
            db.prepare("DELETE FROM notify_channels WHERE id = ?").run(target);
            db.prepare("DELETE FROM push_devices WHERE channel_id = ?").run(target);
            const vault = readApnsVault();
            if (target !== APNS_PROVIDER_VAULT_KEY && Object.hasOwn(vault, target)) {
              delete vault[target];
              writeApnsVault(vault);
            }
            api.emitUpdate("main");
            return { ok: true, output: `Removed '${target}'.` };
          }
          if (sub === "test" && args[1]) {
            const ch = db.prepare("SELECT * FROM notify_channels WHERE id = ?").get(args[1]!) as
              | ChannelRow
              | undefined;
            if (ch) {
              await deliverChannel(ch, {
                severity: "urgent",
                title: "Pitchfork test",
                body: `Test notification via ${ch.kind}.`,
                tag: "pitchfork_test",
              });
              return { ok: true, output: `Delivered test notification to '${ch.id}'.` };
            }
            return { ok: false, output: `Notification target '${args[1]}' not found.` };
          }

          const channels = listChannels();
          const channelIds = new Set(channels.map((c) => c.id));
          const pendingDevices = listDevices().filter((d) => !channelIds.has(d.channel_id));
          const provider = getProviderConfig(readApnsVault());
          if (channels.length === 0 && pendingDevices.length === 0 && !provider) {
            return {
              ok: true,
              output:
                "No push targets configured. Use fk notify add, fk notify apns-setup, or fk notify apns-add.",
            };
          }
          const lines: string[] = [];
          if (provider) {
            const envLabel =
              provider.sandbox === true
                ? "sandbox"
                : provider.sandbox === false
                  ? "production"
                  : "auto";
            lines.push(
              `APNs provider: key ${provider.keyId}, team ${provider.teamId}, bundle ${provider.bundleId ?? "none"}, env ${envLabel}`,
            );
          }
          for (const c of channels) {
            lines.push(
              `${c.id}  [${c.kind} ${c.enabled ? "on" : "off"}]  >=${c.min_severity}  ${c.target || "linux"}`,
            );
          }
          for (const d of pendingDevices) {
            lines.push(
              `${d.channel_id}  [apns pending]  ${d.platform}  ${redactDeviceToken(d.device_token)}  ${d.bundle_id ?? "(no bundle)"}`,
            );
          }
          return { ok: true, output: lines.join("\n") };
        },
      );
    },
  };
}
