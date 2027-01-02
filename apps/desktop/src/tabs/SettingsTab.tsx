import {
  ArrowUpCircle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  KeyRound,
  Lock,
  Mic,
  Plug,
  Plus,
  Puzzle,
  QrCode,
  RefreshCw,
  Save,
  Smartphone,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConnectionSettingsSection } from "../components/ConnectionSettingsSection";
import { ExtensionsSettingsSection } from "../components/ExtensionsSettingsSection";
import { ProviderCatalogSection } from "../components/ProviderCatalogSection";
import { ThemeSettingsPanel } from "../components/ThemeSettingsPanel";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { cn } from "../components/ui/utils";
import { FkdError, isMissingRoute } from "../lib/api";
import {
  api,
  attempt,
  data,
  effectiveStatusBoard,
  getPrefs,
  loadModels,
  notify,
  openWiki,
  refreshProviderCatalog,
  refreshProviders,
  refreshProviderUpdates,
  refreshStatusBoard,
  saveConnection,
  setBenchSide,
  setReactionsPrefs,
  switchModel,
  type TabProps,
  testConnection,
  ui,
  updatePrefs,
} from "../lib/app";
import {
  dictationDeviceStore,
  refreshAudioInputDevices,
  setSelectedDictationDevice,
} from "../lib/dictation";
import { isEmbedRequest } from "../lib/embed";
import { LOOPBACK_URL } from "../lib/prefs";
import {
  defaultLoginCommand,
  formatProviderLabel,
  providerHealthBadge,
} from "../lib/provider-format";
import { DEFAULT_EMOJI_ITEMS, MAX_EMOJI_REACTIONS, parseEmojiReactions } from "../lib/reactions";
import { useStore } from "../lib/store";
import { isTauri } from "../lib/transport";
import type {
  ExtensionManifest,
  MonologueConfigPatch,
  MonologueStatusResponse,
  ProviderStatus,
  TriageMode,
} from "../lib/types";
import { ActionButton, Row, Stack, StatusDot, Surface, Text } from "../ui";

const TRIAGE_MODES: { id: TriageMode; label: string; desc: string }[] = [
  {
    id: "off",
    label: "Off",
    desc: "Manual topic tagging only; decision model disabled.",
  },
  {
    id: "tag_only",
    label: "Tag & group only",
    desc: "Async Topic grouping and queue capture; logs auto-fork candidates without branching.",
  },
  {
    id: "auto_fork",
    label: "Auto-fork mid-turn",
    desc: "Forks independent high-confidence requests while Main is busy, with 1-click Undo.",
  },
];

type DecisionPresetId = "opencode" | "jev" | "openrouter" | "custom";

interface DecisionPreset {
  id: DecisionPresetId;
  label: string;
  endpoint: string;
  model: string;
  apiKeyEnv: string;
  desc: string;
}

const DECISION_PRESETS: readonly DecisionPreset[] = [
  {
    id: "opencode",
    label: "OpenCode",
    endpoint: "http://127.0.0.1:4096/v1/chat/completions",
    model: "opencode/gpt-5-nano",
    apiKeyEnv: "OPENCODE_API_KEY",
    desc: "Local or hosted OpenCode router endpoint",
  },
  {
    id: "jev",
    label: "Jev",
    endpoint: "http://127.0.0.1:4000/v1/chat/completions",
    model: "decision",
    apiKeyEnv: "JEV_API_KEY",
    desc: "Local Jev routing gateway",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    endpoint: "https://openrouter.ai/api/v1/chat/completions",
    model: "openai/gpt-4.1-nano",
    apiKeyEnv: "OPENROUTER_API_KEY",
    desc: "OpenRouter OpenAI-compatible API",
  },
  {
    id: "custom",
    label: "Custom OpenAI-compatible router",
    endpoint: "",
    model: "",
    apiKeyEnv: "",
    desc: "Any OpenAI-compatible chat completions endpoint",
  },
];

function inferDecisionPreset(provider: string | undefined, endpoint: string): DecisionPresetId {
  const p = (provider ?? "").toLowerCase();
  if (p === "opencode" || p === "jev" || p === "openrouter" || p === "custom") return p;
  const url = endpoint.toLowerCase();
  if (url.includes("openrouter.ai")) return "openrouter";
  if (url.includes(":4096")) return "opencode";
  if (url.includes(":4000")) return "jev";
  return "custom";
}

export interface SerializedProviderPatchResult {
  applied: boolean;
  ok: boolean;
  settings?: Record<string, unknown>;
}

/**
 * Serializes per-provider settings PATCH calls through a queue, merging each
 * patch against the latest settings snapshot at send time and discarding stale
 * out-of-order responses whose sequence is older than the latest commit.
 */
export function createSerializedProviderSaver(deps: {
  getLatestSettings: () => Record<string, unknown> | null;
  applySettings: (settings: Record<string, unknown>) => void;
  patchSettings: (patch: {
    providers: Record<string, Record<string, unknown>>;
  }) => Promise<{ settings: Record<string, unknown> } | undefined>;
}) {
  let queue: Promise<void> = Promise.resolve();
  let lastCommittedSettings: Record<string, unknown> | null = null;
  let pendingCount = 0;
  const latestSeqByProvider = new Map<string, number>();

  return {
    getLatestSeq(providerId: string): number {
      return latestSeqByProvider.get(providerId) ?? 0;
    },
    enqueue(
      providerId: string,
      patch: { enabled?: boolean; defaultModel?: string },
    ): Promise<SerializedProviderPatchResult> {
      const seq = (latestSeqByProvider.get(providerId) ?? 0) + 1;
      latestSeqByProvider.set(providerId, seq);
      pendingCount += 1;

      const run = async (): Promise<SerializedProviderPatchResult> => {
        try {
          // Merge external settings with the latest committed queued snapshot only while
          // back-to-back queued writes are draining, never overriding a later external refresh.
          const externalProviders =
            (deps.getLatestSettings()?.providers as
              | Record<string, Record<string, unknown>>
              | undefined) ?? {};
          const committedProviders =
            (lastCommittedSettings?.providers as
              | Record<string, Record<string, unknown>>
              | undefined) ?? {};
          const latestProviders: Record<string, Record<string, unknown>> = {
            ...externalProviders,
            ...committedProviders,
          };
          const existing = latestProviders[providerId] ?? {};
          const nextProviders = {
            ...latestProviders,
            [providerId]: { ...existing, ...patch },
          };
          const out = await deps.patchSettings({ providers: nextProviders });
          if (!out) {
            return { applied: false, ok: false };
          }
          // Always record the committed server snapshot for subsequent queued merges.
          lastCommittedSettings = out.settings;
          // Guard against applying stale UI callbacks when a newer write is queued for this provider.
          if (seq < (latestSeqByProvider.get(providerId) ?? 0)) {
            return { applied: false, ok: true, settings: out.settings };
          }
          deps.applySettings(out.settings);
          return { applied: true, ok: true, settings: out.settings };
        } finally {
          pendingCount -= 1;
          if (pendingCount === 0) {
            lastCommittedSettings = null;
          }
        }
      };

      const resultPromise = queue.then(run, run);
      queue = resultPromise.then(
        () => undefined,
        () => undefined,
      );
      return resultPromise;
    },
  };
}

export function createProviderModelDraftController(initialValue: string) {
  let draft = initialValue;
  let lastCommitted = initialValue;
  let inFlightValue: string | null = null;
  let commitSeq = 0;

  return {
    getDraft: () => draft,
    getLastCommitted: () => lastCommitted,
    isDirty: () => draft !== lastCommitted,
    isInFlight: () => inFlightValue !== null,
    setDraft(next: string) {
      draft = next;
    },
    /** Syncs incoming prop value ONLY when the user has no dirty or in-flight edit. */
    syncExternalValue(next: string): boolean {
      if (draft !== lastCommitted || inFlightValue !== null) {
        return false;
      }
      draft = next;
      lastCommitted = next;
      return true;
    },
    async commit(save: (val: string) => Promise<boolean>): Promise<boolean> {
      const target = draft;
      if (target === lastCommitted) return false;
      const mySeq = ++commitSeq;
      inFlightValue = target;
      let ok = false;
      try {
        ok = await save(target);
      } finally {
        if (mySeq === commitSeq) {
          inFlightValue = null;
        }
      }
      if (ok && mySeq === commitSeq) {
        lastCommitted = target;
      }
      return ok;
    },
  };
}

function ProviderDefaultModelInput({
  providerId,
  value,
  onCommit,
}: {
  providerId: string;
  value: string;
  onCommit: (nextValue: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ctrlRef = useRef<ReturnType<typeof createProviderModelDraftController> | null>(null);
  if (!ctrlRef.current) ctrlRef.current = createProviderModelDraftController(value);

  useEffect(() => {
    if (ctrlRef.current?.syncExternalValue(value)) {
      setDraft(value);
    }
  }, [value]);

  const clearPending = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const flush = useCallback(() => {
    clearPending();
    const ctrl = ctrlRef.current;
    if (!ctrl || !ctrl.isDirty()) return;
    void ctrl.commit(onCommit);
  }, [clearPending, onCommit]);

  useEffect(() => () => clearPending(), [clearPending]);

  return (
    <input
      aria-label={`${formatProviderLabel(providerId)} default model`}
      className="h-7 min-w-[180px] flex-1 rounded-md border border-border bg-surface-raised px-2 font-mono text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
      placeholder="Provider default"
      value={draft}
      onChange={(e) => {
        const next = e.target.value;
        ctrlRef.current?.setDraft(next);
        setDraft(next);
        clearPending();
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          const ctrl = ctrlRef.current;
          if (!ctrl || !ctrl.isDirty()) return;
          void ctrl.commit(onCommit);
        }, 350);
      }}
      onBlur={flush}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          flush();
        }
      }}
    />
  );
}

/** Strips JSONC line & block comments plus trailing commas for client-side live validation. */
function validateJsonc(raw: string): string | null {
  if (!raw.trim()) return "Configuration cannot be empty.";
  let out = "";
  let inStr = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    const next = raw[i + 1] ?? "";
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    out += ch;
  }
  const stripped = out.replace(/,\s*([}\]])/g, "$1");
  try {
    const parsed = JSON.parse(stripped);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return "Root of settings.json must be a JSON object.";
    }
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : "Invalid JSON syntax";
  }
}

export interface PushNotificationsFormState {
  minSeverity: "info" | "warn" | "urgent";
  quietStart: string;
  quietEnd: string;
  cooldownSec: string;
  bell: boolean;
  webhookUrl: string;
  command: string;
}

/** Extracts unified push notification config from `settings.extensions["push-notifications"]`. */
export function extractPushNotificationsConfig(
  settings: Record<string, unknown> | null | undefined,
): PushNotificationsFormState {
  const exts = (settings?.extensions as Record<string, unknown> | undefined) ?? {};
  const raw = (exts["push-notifications"] as Record<string, unknown> | undefined) ?? {};
  const rawSeverity = raw.minSeverity;
  const minSeverity =
    rawSeverity === "urgent" || rawSeverity === "warn" || rawSeverity === "info"
      ? rawSeverity
      : "info";
  return {
    minSeverity,
    quietStart: typeof raw.quietStart === "string" ? raw.quietStart.trim() : "",
    quietEnd: typeof raw.quietEnd === "string" ? raw.quietEnd.trim() : "",
    cooldownSec: String(clampSettingInt(raw.cooldownSec, 30, 0, 86_400)),
    bell: raw.bell !== false,
    webhookUrl: typeof raw.webhookUrl === "string" ? raw.webhookUrl.trim() : "",
    command: typeof raw.command === "string" ? raw.command.trim() : "",
  };
}

/** Validates unified push notification form fields. Returns an error string or null. */
export function validatePushNotificationsForm(form: PushNotificationsFormState): string | null {
  const qStart = form.quietStart.trim();
  const qEnd = form.quietEnd.trim();
  if ((qStart && !qEnd) || (!qStart && qEnd)) {
    return "Set both quiet hours start and end, or leave both blank.";
  }
  if (qStart && !isValidHourMinute(qStart)) {
    return "Quiet hours start must use HH:MM (24-hour format).";
  }
  if (qEnd && !isValidHourMinute(qEnd)) {
    return "Quiet hours end must use HH:MM (24-hour format).";
  }
  const cooldown = parseStrictNonNegativeInt(form.cooldownSec);
  if (cooldown === null || cooldown < 0 || cooldown > 86_400) {
    return "Cooldown must be a whole number between 0 and 86400 seconds.";
  }
  const url = form.webhookUrl.trim();
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return "Webhook URL must start with http:// or https://.";
      }
    } catch {
      return "Webhook URL must be a valid HTTP(S) address.";
    }
  }
  return null;
}

/** Builds the validated patch for `settings.extensions["push-notifications"]`. */
export function buildPushNotificationsPatch(form: PushNotificationsFormState) {
  const err = validatePushNotificationsForm(form);
  if (err) throw new Error(err);
  return {
    minSeverity: form.minSeverity,
    quietStart: form.quietStart.trim(),
    quietEnd: form.quietEnd.trim(),
    cooldownSec: parseStrictNonNegativeInt(form.cooldownSec) ?? 30,
    bell: form.bell,
    webhookUrl: form.webhookUrl.trim(),
    command: form.command.trim(),
  };
}

export interface MonologueFormState {
  enabled: boolean;
  dayIntervalMinutes: string;
  nightIntervalMinutes: string;
  dayStartHour: string;
  dayEndHour: string;
  quietHoursStart: string;
  quietHoursEnd: string;
  timezone: string;
  maxConcurrentDispatches: string;
}

const HH_MM_PATTERN = /^(\d{1,2}):(\d{2})$/;
const STRICT_NON_NEGATIVE_INT_PATTERN = /^\d+$/;

function parseStrictNonNegativeInt(raw: string | number): number | null {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 0 ? raw : null;
  }
  const trimmed = raw.trim();
  if (!STRICT_NON_NEGATIVE_INT_PATTERN.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function isValidHourMinute(value: string): boolean {
  const m = HH_MM_PATTERN.exec(value.trim());
  if (!m) return false;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  return Number.isInteger(hh) && Number.isInteger(mm) && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

function isValidTimezone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed) return true;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    return true;
  } catch (err) {
    if (err instanceof RangeError) return false;
    throw err;
  }
}

function clampSettingInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** Extracts normalized Internal Monologue config from `settings.json` and/or live status. */
export function extractMonologueConfig(
  settings: Record<string, unknown> | null | undefined,
  status?: MonologueStatusResponse | null,
): MonologueFormState {
  const exts = (settings?.extensions as Record<string, unknown> | undefined) ?? {};
  const extRaw = (exts.monologue as Record<string, unknown> | undefined) ?? {};
  const raw = { ...extRaw, ...(status?.settings ?? {}) };
  return {
    enabled: status ? status.enabled : raw.enabled !== false,
    dayIntervalMinutes: String(
      clampSettingInt(status?.dayIntervalMinutes ?? raw.dayIntervalMinutes, 20, 5, 1440),
    ),
    nightIntervalMinutes: String(
      clampSettingInt(status?.nightIntervalMinutes ?? raw.nightIntervalMinutes, 120, 15, 1440),
    ),
    dayStartHour: String(clampSettingInt(status?.dayStartHour ?? raw.dayStartHour, 8, 0, 23)),
    dayEndHour: String(clampSettingInt(status?.dayEndHour ?? raw.dayEndHour, 22, 0, 23)),
    quietHoursStart: typeof raw.quietHoursStart === "string" ? raw.quietHoursStart.trim() : "",
    quietHoursEnd: typeof raw.quietHoursEnd === "string" ? raw.quietHoursEnd.trim() : "",
    timezone:
      typeof (status?.timezone ?? raw.timezone) === "string"
        ? String(status?.timezone ?? raw.timezone).trim()
        : "",
    maxConcurrentDispatches: String(
      clampSettingInt(status?.maxConcurrentDispatches ?? raw.maxConcurrentDispatches, 3, 1, 8),
    ),
  };
}

/** Merges fetched config into the current form without overwriting fields the user edited. */
export function mergeMonologueFormPreservingDirty(
  current: MonologueFormState,
  incoming: MonologueFormState,
  dirtyFields: ReadonlySet<keyof MonologueFormState>,
): MonologueFormState {
  if (dirtyFields.size === 0) return incoming;
  const next: MonologueFormState = { ...incoming };
  for (const key of dirtyFields) {
    if (key === "enabled") next.enabled = current.enabled;
    else next[key] = current[key];
  }
  return next;
}

/** Validates Internal Monologue cadence inputs strictly. Returns an error string or null. */
export function validateMonologueForm(form: MonologueFormState): string | null {
  const dayInterval = parseStrictNonNegativeInt(form.dayIntervalMinutes);
  if (dayInterval === null || dayInterval < 5 || dayInterval > 1440) {
    return "Day interval must be a whole number between 5 and 1440 minutes.";
  }
  const nightInterval = parseStrictNonNegativeInt(form.nightIntervalMinutes);
  if (nightInterval === null || nightInterval < 15 || nightInterval > 1440) {
    return "Night interval must be a whole number between 15 and 1440 minutes.";
  }
  const dayStart = parseStrictNonNegativeInt(form.dayStartHour);
  if (dayStart === null || dayStart < 0 || dayStart > 23) {
    return "Day start hour must be a whole number between 0 and 23.";
  }
  const dayEnd = parseStrictNonNegativeInt(form.dayEndHour);
  if (dayEnd === null || dayEnd < 0 || dayEnd > 23) {
    return "Day end hour must be a whole number between 0 and 23.";
  }
  const qStart = form.quietHoursStart.trim();
  const qEnd = form.quietHoursEnd.trim();
  if ((qStart && !qEnd) || (!qStart && qEnd)) {
    return "Set both quiet hours start and end, or leave both blank.";
  }
  if (qStart && !isValidHourMinute(qStart)) {
    return "Quiet hours start must use HH:MM (24-hour format).";
  }
  if (qEnd && !isValidHourMinute(qEnd)) {
    return "Quiet hours end must use HH:MM (24-hour format).";
  }
  if (!isValidTimezone(form.timezone)) {
    return "Timezone must be a valid IANA name (for example, America/New_York or UTC).";
  }
  const maxConcurrent = parseStrictNonNegativeInt(form.maxConcurrentDispatches);
  if (maxConcurrent === null || maxConcurrent < 1 || maxConcurrent > 8) {
    return "Max concurrent dispatches must be a whole number between 1 and 8.";
  }
  return null;
}

/** Builds the validated persistence patch for `settings.extensions.monologue`. */
export function buildMonologueConfigPatch(form: MonologueFormState): MonologueConfigPatch {
  const err = validateMonologueForm(form);
  if (err) throw new Error(err);
  return {
    enabled: form.enabled,
    dayIntervalMinutes: parseStrictNonNegativeInt(form.dayIntervalMinutes) ?? 20,
    nightIntervalMinutes: parseStrictNonNegativeInt(form.nightIntervalMinutes) ?? 120,
    dayStartHour: parseStrictNonNegativeInt(form.dayStartHour) ?? 8,
    dayEndHour: parseStrictNonNegativeInt(form.dayEndHour) ?? 22,
    quietHoursStart: form.quietHoursStart.trim(),
    quietHoursEnd: form.quietHoursEnd.trim(),
    timezone: form.timezone.trim(),
    maxConcurrentDispatches: parseStrictNonNegativeInt(form.maxConcurrentDispatches) ?? 3,
  };
}

export interface MonologueRosterSummaryRow {
  key: string;
  priority: string;
  cadence: string;
  state: "halted" | "active" | "due" | "backoff" | "idle" | "paused";
  adHoc?: boolean;
  loopKey?: string;
  loopRounds?: number;
  haltReason?: string;
}

/** Merges canonical roster entries with live job states and halted loops, omitting settled ad-hoc one-offs. */
export function buildMonologueRosterSummary(
  status: MonologueStatusResponse | null,
): MonologueRosterSummaryRow[] {
  if (!status) return [];
  const hasCanonicalRoster = Array.isArray(status.rosterJobs);
  const standingList = hasCanonicalRoster ? status.rosterJobs! : status.dueJobs;
  const standingByKey = new Map(standingList.map((j) => [j.key, j]));
  const dueByKey = new Map(status.dueJobs.map((j) => [j.key, j]));
  const stateByKey = new Map(status.jobs.map((j) => [j.jobKey, j]));
  const haltedByKey = new Map((status.haltedLoops ?? []).map((h) => [h.loopKey, h]));
  const haltedByJobKey = new Map((status.haltedLoops ?? []).map((h) => [h.jobKey, h]));
  const coveredHaltedLoops = new Set<string>();
  const nowMs = Date.now();
  const rows: MonologueRosterSummaryRow[] = [];

  for (const roster of standingList) {
    const job = stateByKey.get(roster.key);
    const halted =
      haltedByKey.get(roster.key) ??
      haltedByJobKey.get(roster.key) ??
      (job?.loopKey ? haltedByKey.get(job.loopKey) : undefined);
    const isHalted = Boolean(halted || job?.haltedAt);
    const backoffActive = job?.backoffUntil ? Date.parse(job.backoffUntil) > nowMs : false;
    const state: MonologueRosterSummaryRow["state"] = isHalted
      ? "halted"
      : job?.activeThreadId
        ? "active"
        : backoffActive
          ? "backoff"
          : roster.paused
            ? "paused"
            : dueByKey.has(roster.key)
              ? "due"
              : "idle";
    if (isHalted) {
      coveredHaltedLoops.add(halted?.loopKey ?? job?.loopKey ?? roster.key);
    }
    rows.push({
      key: roster.key,
      priority: roster.priority,
      cadence: roster.cadence,
      state,
      ...(isHalted
        ? {
            loopKey: halted?.loopKey ?? job?.loopKey ?? roster.key,
            loopRounds: halted?.loopRounds ?? job?.loopRounds ?? 2,
            haltReason:
              halted?.haltReason ??
              job?.haltReason ??
              job?.lastSummary ??
              "Halted after 2 failed rounds.",
          }
        : {}),
    });
  }

  for (const halted of status.haltedLoops ?? []) {
    if (coveredHaltedLoops.has(halted.loopKey) || standingByKey.has(halted.jobKey)) continue;
    coveredHaltedLoops.add(halted.loopKey);
    rows.push({
      key: halted.loopKey,
      priority: "",
      cadence: "",
      state: "halted",
      adHoc: hasCanonicalRoster,
      loopKey: halted.loopKey,
      loopRounds: halted.loopRounds,
      haltReason: halted.haltReason,
    });
  }

  for (const job of status.jobs) {
    if (standingByKey.has(job.jobKey)) continue;
    const effectiveLoop = job.loopKey ?? job.jobKey;
    if (job.haltedAt && !coveredHaltedLoops.has(effectiveLoop)) {
      coveredHaltedLoops.add(effectiveLoop);
      rows.push({
        key: effectiveLoop,
        priority: "",
        cadence: "",
        state: "halted",
        ...(hasCanonicalRoster ? { adHoc: true } : {}),
        loopKey: effectiveLoop,
        loopRounds: job.loopRounds ?? 2,
        haltReason: job.haltReason ?? job.lastSummary ?? "Halted after 2 failed rounds.",
      });
      continue;
    }
    if (coveredHaltedLoops.has(effectiveLoop)) continue;
    const backoffActive = job.backoffUntil ? Date.parse(job.backoffUntil) > nowMs : false;
    if (!job.activeThreadId && !backoffActive) continue;
    rows.push({
      key: job.jobKey,
      priority: "",
      cadence: "",
      state: job.activeThreadId ? "active" : "backoff",
      ...(hasCanonicalRoster ? { adHoc: true } : {}),
    });
  }

  const stateRank: Record<MonologueRosterSummaryRow["state"], number> = {
    halted: 0,
    active: 1,
    due: 2,
    backoff: 3,
    idle: 4,
    paused: 5,
  };
  const priorityRank: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
  return rows.sort(
    (a, b) =>
      stateRank[a.state] - stateRank[b.state] ||
      (priorityRank[a.priority] ?? 9) - (priorityRank[b.priority] ?? 9) ||
      a.key.localeCompare(b.key),
  );
}

function formatMonologueTimestamp(iso: unknown): string {
  if (typeof iso !== "string" || !iso) return "Never";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Never";
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** Extracts whether `::next` action cards are enabled in `settings.json` (defaults to true). */
export function extractNextRowEnabled(
  settings: Record<string, unknown> | null | undefined,
): boolean {
  const agentReplies = settings?.agentReplies as Record<string, unknown> | undefined;
  return agentReplies?.nextRow !== false;
}

/** Builds the persistence patch for the `agentReplies.nextRow` setting. */
export function buildAgentRepliesPatch(nextRow: boolean): {
  agentReplies: { nextRow: boolean };
} {
  return { agentReplies: { nextRow } };
}

const SHORTCUTS: [string, string][] = [
  ["⌘B", "Toggle Workbench"],
  ["⌘\\", "Swap Workbench side (Right ⇄ Left)"],
  ["⌘⇧↩", "Expand / restore Workbench full width"],
  ["⌘T", "Open New Tab"],
  ["⌘W", "Close active Workbench tab"],
  ["⌘,", "Open Settings"],
  ["⌘K", "Command palette & ledger search"],
  ["⌘F", "Inline find in chat"],
  ["⌘⇧B", "Fork interactive Branch from Main"],
  ["⌘⇧S", "Jump to Status"],
  ["⌘⇧W", "Jump to Wiki"],
  ["⌘⇧L", "Jump to Immutable Ledger"],
  ["Esc Esc / ⌘.", "Interrupt active turn"],
];

/**
 * Aligns `targetEl` to the top of `scrollContainer` immediately and keeps it pinned
 * across async layout growth above it for a bounded settle window, cancelling immediately
 * when the user manually scrolls or interacts.
 */
export function createSectionScrollSettler(
  targetEl: HTMLElement,
  scrollContainer: HTMLElement,
  contentEl: HTMLElement | null,
  opts?: { settleMs?: number },
): () => void {
  const settleMs = opts?.settleMs ?? 1500;
  let cancelled = false;
  let rafId = 0;

  const align = () => {
    if (cancelled) return;
    const cRect = scrollContainer.getBoundingClientRect();
    const tRect = targetEl.getBoundingClientRect();
    const scrollMt = Number.parseFloat(getComputedStyle(targetEl).scrollMarginTop) || 0;
    const delta = tRect.top - cRect.top - scrollMt;
    if (Math.abs(delta) > 1) {
      scrollContainer.scrollTop += delta;
    }
  };

  const cleanup = () => {
    if (cancelled) return;
    cancelled = true;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    clearTimeout(timer);
    observer?.disconnect();
    scrollContainer.removeEventListener("wheel", cleanup);
    scrollContainer.removeEventListener("touchstart", cleanup);
    scrollContainer.removeEventListener("pointerdown", cleanup);
    scrollContainer.removeEventListener("keydown", onKeyDown);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (
      e.key === "ArrowDown" ||
      e.key === "ArrowUp" ||
      e.key === "PageDown" ||
      e.key === "PageUp" ||
      e.key === "Home" ||
      e.key === "End" ||
      e.key === " "
    ) {
      cleanup();
    }
  };

  scrollContainer.addEventListener("wheel", cleanup, { passive: true });
  scrollContainer.addEventListener("touchstart", cleanup, { passive: true });
  scrollContainer.addEventListener("pointerdown", cleanup, { passive: true });
  scrollContainer.addEventListener("keydown", onKeyDown);

  const observer =
    typeof ResizeObserver !== "undefined" && contentEl
      ? new ResizeObserver(() => {
          if (cancelled) return;
          if (rafId) cancelAnimationFrame(rafId);
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            align();
          });
        })
      : null;
  if (observer && contentEl) observer.observe(contentEl);

  align();
  rafId = requestAnimationFrame(() => {
    if (cancelled) return;
    align();
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      align();
    });
  });

  const timer = setTimeout(cleanup, settleMs);
  return cleanup;
}

export function SettingsTab(_props: TabProps) {
  const initial = getPrefs();
  const [serverUrl, setServerUrl] = useState(initial.serverUrl);
  const [token, setToken] = useState(initial.token);
  const [recentHosts, setRecentHosts] = useState<string[]>(initial.recentHosts);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string>("");
  const [pairOpen, setPairOpen] = useState(false);

  const [extensions, setExtensions] = useState<ExtensionManifest[]>([]);
  const [rawExpanded, setRawExpanded] = useState(false);
  const [rawJson, setRawJson] = useState("");
  const [settingsPath, setSettingsPath] = useState("");
  const [rawServerErrors, setRawServerErrors] = useState<string[]>([]);
  const [savingRaw, setSavingRaw] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [openLoginId, setOpenLoginId] = useState<string | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updatingProviderId, setUpdatingProviderId] = useState<string | null>(null);
  const [providerUpdateErrors, setProviderUpdateErrors] = useState<Record<string, string>>({});

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const appearanceRef = useRef<HTMLDivElement>(null);
  const connectionRef = useRef<HTMLDivElement>(null);
  const providersRef = useRef<HTMLDivElement>(null);
  const scrollSettlerRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      scrollSettlerRef.current?.();
      scrollSettlerRef.current = null;
    },
    [],
  );

  const reactionsPrefs = useStore(ui, (s) => s.reactions);
  const parsedReactions = useMemo(
    () => parseEmojiReactions(reactionsPrefs.emojiItems),
    [reactionsPrefs.emojiItems],
  );
  const side = useStore(ui, (s) => s.side);
  const settingsSection = useStore(ui, (s) => s.settingsSection);
  const providers = useStore(data, (s) => s.providers);
  const providerUpdates = useStore(data, (s) => s.providerUpdates);
  const providerUpdateCount = useStore(data, (s) => s.providerUpdateCount);
  const providerUpdatesError = useStore(data, (s) => s.providerUpdatesError);
  const models = useStore(data, (s) => s.models);
  const status = useStore(data, (s) => s.status);
  const settings = useStore(data, (s) => s.settings);
  const secretsRev = useStore(data, (s) => s.secretsRev);
  const connMode = useStore(data, (s) => s.mode);
  const connWsState = useStore(data, (s) => s.wsState);
  const connHost = useStore(data, (s) => s.host);
  const connBaseUrl = useStore(data, (s) => s.baseUrl);
  const connLatencyMs = useStore(data, (s) => s.latencyMs);
  const connLatestSeq = useStore(data, (s) => s.latestSeq);
  const dictationDeviceId = useStore(dictationDeviceStore, (s) => s.selectedDeviceId);
  const dictationDevices = useStore(dictationDeviceStore, (s) => s.devices);
  const nativeKeychain = isTauri();

  useEffect(() => {
    void refreshAudioInputDevices();
    const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!md || typeof md.addEventListener !== "function") return;
    const onDeviceChange = () => void refreshAudioInputDevices();
    md.addEventListener("devicechange", onDeviceChange);
    return () => md.removeEventListener("devicechange", onDeviceChange);
  }, []);

  const triageObj = useMemo(
    () => (settings?.triage as Record<string, unknown> | undefined) ?? {},
    [settings],
  );
  const providersConfig = useMemo(
    () => (settings?.providers as Record<string, Record<string, unknown>> | undefined) ?? {},
    [settings],
  );
  const updatesByProviderId = useMemo(() => {
    const map: Record<
      string,
      {
        latestVersion: string;
        updateAvailable: boolean;
        updateCommand: string;
        agentPrompt: string;
      }
    > = {};
    for (const u of providerUpdates) {
      map[u.providerId] = {
        latestVersion: u.latestVersion,
        updateAvailable: u.updateAvailable,
        updateCommand: u.updateCommand,
        agentPrompt: u.agentPrompt,
      };
    }
    return map;
  }, [providerUpdates]);

  const handleCheckProviderUpdates = useCallback(async () => {
    setCheckingUpdates(true);
    try {
      await refreshProviders();
      const res = await refreshProviderUpdates({ refresh: true, wait: true });
      if (!res.ok) {
        notify(res.error || "Could not check provider updates", "error");
        return;
      }
      const count = data.get().providerUpdateCount;
      notify(
        count > 0
          ? `${count} provider ${count === 1 ? "update" : "updates"} available`
          : "All providers are up to date",
        "info",
      );
    } finally {
      setCheckingUpdates(false);
    }
  }, []);

  const handleUpdateProvider = useCallback(
    async (providerId: string) => {
      if (updatingProviderId) return;
      setUpdatingProviderId(providerId);
      setProviderUpdateErrors((prev) => {
        if (!(providerId in prev)) return prev;
        const next = { ...prev };
        delete next[providerId];
        return next;
      });
      try {
        const res = await api().updateProvider(providerId);
        if (res.ok) {
          notify(res.message, "info");
          await Promise.all([
            refreshProviders(),
            refreshProviderUpdates({ refresh: true, wait: true }),
            refreshProviderCatalog({ refresh: false }),
          ]);
        } else {
          setProviderUpdateErrors((prev) => ({ ...prev, [providerId]: res.message }));
          notify(res.message, "error");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Update failed";
        setProviderUpdateErrors((prev) => ({ ...prev, [providerId]: msg }));
        notify(msg, "error");
      } finally {
        setUpdatingProviderId(null);
      }
    },
    [updatingProviderId],
  );

  const initialTriageMode: TriageMode = useStore(data, (s) => {
    const raw = (s.settings?.triage as Record<string, unknown> | undefined)?.mode;
    if (raw === "off" || raw === "tag_only" || raw === "auto_fork") return raw;
    return effectiveStatusBoard(s).triageMode;
  });

  // Decision model editable state
  const [triageMode, setTriageModeState] = useState<TriageMode>(initialTriageMode);
  const [triagePreset, setTriagePreset] = useState<DecisionPresetId>(() =>
    inferDecisionPreset(
      typeof triageObj.provider === "string" ? triageObj.provider : undefined,
      typeof triageObj.endpoint === "string" ? triageObj.endpoint : "",
    ),
  );
  const [triageEndpoint, setTriageEndpoint] = useState(
    typeof triageObj.endpoint === "string"
      ? triageObj.endpoint
      : "http://127.0.0.1:4000/v1/chat/completions",
  );
  const [triageModel, setTriageModel] = useState(
    typeof triageObj.model === "string" ? triageObj.model : "decision",
  );
  const [triageApiKeyEnv, setTriageApiKeyEnv] = useState(
    typeof triageObj.apiKeyEnv === "string" ? triageObj.apiKeyEnv : "",
  );
  const [triageConfidence, setTriageConfidence] = useState(
    typeof triageObj.minConfidence === "number" ? triageObj.minConfidence : 0.85,
  );
  const [savingTriage, setSavingTriage] = useState(false);
  const [testingTriage, setTestingTriage] = useState(false);
  const [triageTestMsg, setTriageTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Internal Monologue editable state
  const [monologueStatus, setMonologueStatus] = useState<MonologueStatusResponse | null>(null);
  const [monologueForm, setMonologueForm] = useState<MonologueFormState>(() =>
    extractMonologueConfig(settings),
  );
  const monologueEditRevRef = useRef(0);
  const monologueDirtyFieldsRef = useRef<Set<keyof MonologueFormState>>(new Set());
  const [savingMonologue, setSavingMonologue] = useState(false);
  const [runningMonologue, setRunningMonologue] = useState(false);
  const [resumingLoopKey, setResumingLoopKey] = useState<string | null>(null);
  const [monologueMsg, setMonologueMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Unified Push Notifications editable state
  const [pushForm, setPushForm] = useState<PushNotificationsFormState>(() =>
    extractPushNotificationsConfig(settings),
  );
  const pushDirtyRef = useRef(false);
  const [savingPush, setSavingPush] = useState(false);
  const [pushMsg, setPushMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // Agent Replies editable state
  const [nextRowEnabled, setNextRowEnabled] = useState(() => extractNextRowEnabled(settings));
  const [savingNextRow, setSavingNextRow] = useState(false);
  const [nextRowMsg, setNextRowMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [defProvider, setDefProvider] = useState(
    (typeof settings?.defaultProvider === "string" && settings.defaultProvider) ||
      initial.defaultProvider ||
      status?.defaultProvider ||
      providers[0]?.id ||
      "",
  );
  const [defModel, setDefModel] = useState(
    (typeof settings?.defaultModel === "string" && settings.defaultModel) ||
      initial.defaultModel ||
      status?.activeMainSegment?.model ||
      "",
  );

  useEffect(() => {
    if (secretsRev > 0) {
      const p = getPrefs();
      setToken(p.token);
      setRecentHosts(p.recentHosts);
    }
  }, [secretsRev]);

  useEffect(() => {
    const target =
      settingsSection === "appearance"
        ? appearanceRef.current
        : settingsSection === "connection"
          ? connectionRef.current
          : settingsSection === "providers"
            ? providersRef.current
            : null;
    if (!target) return;
    ui.set({ settingsSection: null });
    scrollSettlerRef.current?.();
    scrollSettlerRef.current = null;
    const scroller = scrollContainerRef.current;
    if (!scroller) {
      target.scrollIntoView({ behavior: "auto", block: "start" });
      return;
    }
    // Hold the settler handle in a ref so clearing settingsSection to null does NOT
    // trigger an effect cleanup that tears down the ResizeObserver prematurely.
    scrollSettlerRef.current = createSectionScrollSettler(
      target,
      scroller,
      scrollContentRef.current,
    );
  }, [settingsSection]);

  useEffect(() => {
    void loadModels(defProvider);
  }, [defProvider]);

  useEffect(() => {
    for (const p of providers) {
      void loadModels(p.id);
    }
  }, [providers]);

  const loadRawSettings = useCallback(async () => {
    try {
      const res = await api().settingsRaw();
      setRawJson(res.raw);
      setSettingsPath(res.filePath);
      setRawServerErrors([]);
      if (res.settings) {
        data.set({ settings: res.settings });
        const t = (res.settings.triage as Record<string, unknown> | undefined) ?? {};
        if (t.mode === "off" || t.mode === "tag_only" || t.mode === "auto_fork") {
          setTriageModeState(t.mode);
        }
        const ep = typeof t.endpoint === "string" ? t.endpoint : "";
        if (ep) setTriageEndpoint(ep);
        if (typeof t.model === "string") setTriageModel(t.model);
        if (typeof t.apiKeyEnv === "string") setTriageApiKeyEnv(t.apiKeyEnv);
        if (typeof t.minConfidence === "number") setTriageConfidence(t.minConfidence);
        setTriagePreset(
          inferDecisionPreset(typeof t.provider === "string" ? t.provider : undefined, ep),
        );
        if (typeof res.settings.defaultProvider === "string" && res.settings.defaultProvider) {
          setDefProvider(res.settings.defaultProvider);
        }
        setNextRowEnabled(extractNextRowEnabled(res.settings));
        if (!pushDirtyRef.current) {
          setPushForm(extractPushNotificationsConfig(res.settings));
        }
        if (typeof res.settings.defaultModel === "string") {
          setDefModel(res.settings.defaultModel);
        }
      }
    } catch {
      // optional
    }
  }, []);

  useEffect(() => {
    void loadRawSettings();
    let cancelled = false;
    (async () => {
      try {
        const list = await api().extensions();
        if (!cancelled) setExtensions(list);
      } catch {
        // optional
      }
    })();
    (async () => {
      try {
        const res = await api().monologueStatus();
        if (cancelled || !res) return;
        setMonologueStatus(res);
        const incoming = extractMonologueConfig(data.get().settings, res);
        setMonologueForm((prev) =>
          mergeMonologueFormPreservingDirty(prev, incoming, monologueDirtyFieldsRef.current),
        );
      } catch {
        // optional if monologue extension is unavailable
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadRawSettings]);

  const rawValidationError = useMemo(() => (rawJson ? validateJsonc(rawJson) : null), [rawJson]);

  const embedMode = isEmbedRequest();

  const runTest = async () => {
    if (embedMode) {
      setTestResult("Disabled in interactive demo preview");
      return;
    }
    setTesting(true);
    setTestResult("");
    try {
      const res = await testConnection(serverUrl.trim(), token.trim());
      setTestResult(`Connected · ${res.latencyMs}ms · ledger #${res.latestSeq}`);
    } catch (err) {
      setTestResult(`Failed · ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTesting(false);
    }
  };

  const applyConnection = async () => {
    if (embedMode) return;
    const ok = await attempt("Save connection failed", () => saveConnection(serverUrl, token));
    if (ok !== undefined) {
      setRecentHosts(getPrefs().recentHosts);
      notify("Connection saved");
    }
  };

  const removeRecentHost = (url: string) => {
    const next = recentHosts.filter((h) => h !== url);
    setRecentHosts(next);
    updatePrefs({ recentHosts: next });
  };

  const handleDefaultProviderChange = async (nextProvider: string) => {
    setDefProvider(nextProvider);
    updatePrefs({ defaultProvider: nextProvider });
    void switchModel(nextProvider);
    const out = await attempt("Save default provider failed", () =>
      api().patchSettings({ defaultProvider: nextProvider }),
    );
    if (out) {
      data.set({ settings: out.settings });
      void loadRawSettings();
    }
  };

  const handleDefaultModelChange = async (nextModel: string) => {
    setDefModel(nextModel);
    updatePrefs({ defaultModel: nextModel });
    void switchModel(defProvider, nextModel);
    const out = await attempt("Save default model failed", () =>
      api().patchSettings({ defaultProvider: defProvider, defaultModel: nextModel }),
    );
    if (out) {
      data.set({ settings: out.settings });
      void loadRawSettings();
    }
  };

  const applyDecisionPreset = (presetId: DecisionPresetId) => {
    setTriagePreset(presetId);
    const preset = DECISION_PRESETS.find((p) => p.id === presetId);
    if (!preset || presetId === "custom") return;
    setTriageEndpoint(preset.endpoint);
    setTriageModel(preset.model);
    setTriageApiKeyEnv(preset.apiKeyEnv);
    setTriageTestMsg(null);
  };

  const saveDecisionConfig = async () => {
    setSavingTriage(true);
    try {
      const clampedConfidence = Math.max(0.5, Math.min(0.98, Number(triageConfidence) || 0.85));
      const nextTriage = {
        ...triageObj,
        enabled: triageMode !== "off",
        mode: triageMode,
        provider: triagePreset,
        endpoint: triageEndpoint.trim(),
        model: triageModel.trim(),
        apiKeyEnv: triageApiKeyEnv.trim(),
        minConfidence: Number(clampedConfidence.toFixed(2)),
      };
      const out = await attempt("Save decision model failed", () =>
        api().patchSettings({ triage: nextTriage }),
      );
      if (out) {
        data.set({ settings: out.settings });
        void loadRawSettings();
        void refreshStatusBoard();
        notify("Saved decision model routing");
      }
    } finally {
      setSavingTriage(false);
    }
  };

  const updateMonologueField = <K extends keyof MonologueFormState>(
    key: K,
    value: MonologueFormState[K],
  ) => {
    monologueEditRevRef.current += 1;
    monologueDirtyFieldsRef.current.add(key);
    setMonologueForm((prev) => ({ ...prev, [key]: value }));
    setMonologueMsg(null);
  };

  const refreshMonologueStatus = useCallback(async () => {
    try {
      const next = await api().monologueStatus();
      setMonologueStatus(next);
      return next;
    } catch (err) {
      console.debug("refreshMonologueStatus failed:", err);
      return null;
    }
  }, []);

  const saveMonologueConfig = async () => {
    const validationError = validateMonologueForm(monologueForm);
    if (validationError) {
      setMonologueMsg({ ok: false, text: validationError });
      return;
    }
    const savedRev = monologueEditRevRef.current;
    setSavingMonologue(true);
    setMonologueMsg(null);
    try {
      const patch = buildMonologueConfigPatch(monologueForm);
      const out = await attempt("Save monologue settings failed", () =>
        api().updateMonologueConfig(patch),
      );
      if (out?.settings) {
        data.set({ settings: out.settings });
        void loadRawSettings();
        const nextStatus = await refreshMonologueStatus();
        const incoming = extractMonologueConfig(out.settings, nextStatus);
        if (monologueEditRevRef.current === savedRev) {
          monologueDirtyFieldsRef.current.clear();
          setMonologueForm(incoming);
        } else {
          // Preserve edits the user made while saving/refreshing was in flight.
          setMonologueForm((prev) =>
            mergeMonologueFormPreservingDirty(prev, incoming, monologueDirtyFieldsRef.current),
          );
        }
        setMonologueMsg({ ok: true, text: "Saved" });
      }
    } finally {
      setSavingMonologue(false);
    }
  };

  const updatePushField = <K extends keyof PushNotificationsFormState>(
    key: K,
    value: PushNotificationsFormState[K],
  ) => {
    pushDirtyRef.current = true;
    setPushForm((prev) => ({ ...prev, [key]: value }));
    setPushMsg(null);
  };

  const savePushNotificationsConfig = async () => {
    const validationError = validatePushNotificationsForm(pushForm);
    if (validationError) {
      setPushMsg({ ok: false, text: validationError });
      return;
    }
    setSavingPush(true);
    setPushMsg(null);
    try {
      const patch = buildPushNotificationsPatch(pushForm);
      const out = await attempt("Save notifications failed", () =>
        api().updatePushNotificationsConfig(patch),
      );
      if (out?.settings) {
        pushDirtyRef.current = false;
        data.set({ settings: out.settings });
        setPushForm(extractPushNotificationsConfig(out.settings));
        void loadRawSettings();
        setPushMsg({ ok: true, text: "Saved" });
      }
    } finally {
      setSavingPush(false);
    }
  };

  const toggleNextRow = async () => {
    const nextValue = !nextRowEnabled;
    setNextRowEnabled(nextValue);
    setSavingNextRow(true);
    setNextRowMsg(null);
    try {
      const out = await attempt("Save Agent Replies setting failed", () =>
        api().patchSettings(buildAgentRepliesPatch(nextValue)),
      );
      if (out) {
        data.set({ settings: out.settings });
        void loadRawSettings();
        setNextRowMsg({ ok: true, text: nextValue ? "Enabled" : "Disabled" });
      } else {
        setNextRowEnabled(!nextValue);
      }
    } finally {
      setSavingNextRow(false);
    }
  };

  const runMonologueNow = async () => {
    setRunningMonologue(true);
    setMonologueMsg(null);
    try {
      const res = await api().runMonologue("Manual run from Settings");
      setMonologueMsg({
        ok: res.ok !== false,
        text: res.message || res.reason || (res.ok ? "Wake-up started." : "Could not start run."),
      });
      await refreshMonologueStatus();
    } catch (err) {
      setMonologueMsg({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setRunningMonologue(false);
    }
  };

  const resumeHaltedLoop = async (loopKey: string) => {
    setResumingLoopKey(loopKey);
    setMonologueMsg(null);
    try {
      await api().resumeMonologueLoop(loopKey);
      setMonologueMsg({ ok: true, text: `Resumed ${loopKey}` });
      await refreshMonologueStatus();
    } catch (err) {
      setMonologueMsg({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setResumingLoopKey(null);
    }
  };

  const monologueRosterRows = useMemo(
    () => buildMonologueRosterSummary(monologueStatus),
    [monologueStatus],
  );
  const haltedLoopCount = useMemo(
    () => monologueRosterRows.filter((r) => r.state === "halted").length,
    [monologueRosterRows],
  );

  const runTriageTest = async () => {
    setTestingTriage(true);
    setTriageTestMsg(null);
    try {
      const res = await api().testTriage({
        provider: triagePreset,
        endpoint: triageEndpoint.trim(),
        model: triageModel.trim(),
        ...(triageApiKeyEnv.trim() ? { apiKeyEnv: triageApiKeyEnv.trim() } : {}),
      });
      if (res.ok) {
        const ms = res.latencyMs ? ` · ${res.latencyMs}ms` : "";
        setTriageTestMsg({
          ok: true,
          text: `${res.message || "Reachable"}${ms}`,
        });
      } else {
        setTriageTestMsg({
          ok: false,
          text: res.error || res.message || "Endpoint check failed",
        });
      }
    } catch (err) {
      if (isMissingRoute(err)) {
        setTriageTestMsg({
          ok: false,
          text: "Connected fkd daemon does not expose /api/v1/triage/test yet.",
        });
      } else {
        setTriageTestMsg({
          ok: false,
          text: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      setTestingTriage(false);
    }
  };

  const providerSaverRef = useRef<ReturnType<typeof createSerializedProviderSaver> | null>(null);
  if (!providerSaverRef.current) {
    providerSaverRef.current = createSerializedProviderSaver({
      getLatestSettings: () => data.get().settings,
      applySettings: (nextSettings) => data.set({ settings: nextSettings }),
      patchSettings: (patch) => attempt("Update provider failed", () => api().patchSettings(patch)),
    });
  }

  const updateProviderSetting = async (
    providerId: string,
    patch: { enabled?: boolean; defaultModel?: string },
  ): Promise<boolean> => {
    const saver = providerSaverRef.current;
    if (!saver) return false;
    const res = await saver.enqueue(providerId, patch);
    if (res.ok && res.applied) {
      void loadRawSettings();
      void refreshProviders();
      notify(`Updated ${providerId}`);
    }
    return res.ok;
  };

  const copyCommand = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(cmd);
      setTimeout(() => setCopiedCmd((cur) => (cur === cmd ? null : cur)), 1800);
    } catch {
      notify(`Run: ${cmd}`);
    }
  };

  const saveJson = async () => {
    if (rawValidationError) {
      notify("Fix JSON syntax errors before saving", "error");
      return;
    }
    setSavingRaw(true);
    setRawServerErrors([]);
    try {
      const out = await api().putSettingsRaw(rawJson);
      if (out.issues && out.issues.length > 0) {
        setRawServerErrors(out.issues.map((i) => `${i.path}: ${i.message}`));
        notify("Settings validation failed", "error");
        return;
      }
      if (out.settings) data.set({ settings: out.settings });
      if (typeof out.raw === "string") setRawJson(out.raw);
      void refreshStatusBoard();
      void refreshProviders();
      notify("Saved settings.json");
    } catch (err) {
      if (err instanceof FkdError && Array.isArray(err.body.issues)) {
        const issues = err.body.issues as { path?: string; message?: string }[];
        setRawServerErrors(issues.map((i) => `${i.path ?? "settings"}: ${i.message ?? "invalid"}`));
      } else {
        setRawServerErrors([err instanceof Error ? err.message : String(err)]);
      }
      notify("Save settings.json failed", "error");
    } finally {
      setSavingRaw(false);
    }
  };

  const providerModels = models[defProvider] ?? [];
  const connHostLabel = connHost || (connMode === "demo" ? "demo" : "local");
  const connDotTone =
    connMode === "demo"
      ? "info"
      : connWsState === "open"
        ? "success"
        : connWsState === "connecting"
          ? "warning"
          : "danger";
  const connStatusLabel =
    connMode === "demo"
      ? "Demo"
      : connWsState === "open"
        ? "Connected"
        : connWsState === "connecting"
          ? "Connecting"
          : "Disconnected";

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div ref={scrollContainerRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
        <div ref={scrollContentRef} className="mx-auto flex max-w-2xl flex-col gap-5">
          {/* 1. Appearance & Theme */}
          <Surface
            ref={appearanceRef}
            id="settings-appearance"
            level="raised"
            bordered="all"
            radius="lg"
            padding="md"
            className="scroll-mt-4"
          >
            <ThemeSettingsPanel />

            <div className="mt-4 flex items-center justify-between border-t border-border-seam pt-3">
              <span className="text-xs text-muted-foreground">Workbench opens on</span>
              <div className="inline-flex items-center gap-0.5 rounded-md border border-border-seam bg-surface-recessed p-0.5">
                <button
                  type="button"
                  className={cn(
                    "h-6 cursor-pointer rounded px-2.5 text-xs font-medium transition-colors",
                    side === "right"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => setBenchSide("right")}
                >
                  Right (50/50)
                </button>
                <button
                  type="button"
                  className={cn(
                    "h-6 cursor-pointer rounded px-2.5 text-xs font-medium transition-colors",
                    side === "left"
                      ? "bg-background text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  onClick={() => setBenchSide("left")}
                >
                  Left (60/40)
                </button>
              </div>
            </div>
          </Surface>

          {/* 2. Model & Decision Routing Defaults */}
          <Surface level="raised" bordered="all" radius="lg" padding="md">
            <h3 className="mb-3 text-sm font-medium text-foreground">
              Model &amp; Decision Routing Defaults
            </h3>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">Default Provider</span>
                <select
                  className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:border-input focus:outline-none"
                  value={defProvider}
                  onChange={(e) => void handleDefaultProviderChange(e.target.value)}
                >
                  {(providers.length ? providers : defProvider ? [{ id: defProvider }] : []).map(
                    (p) => (
                      <option key={p.id} value={p.id}>
                        {formatProviderLabel(p.id, "displayName" in p ? p.displayName : undefined)}
                      </option>
                    ),
                  )}
                </select>
              </label>

              <label className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">Default Model</span>
                <select
                  className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:border-input focus:outline-none"
                  value={defModel}
                  onChange={(e) => void handleDefaultModelChange(e.target.value)}
                >
                  {providerModels.length === 0 && defModel && (
                    <option value={defModel}>{defModel}</option>
                  )}
                  {providerModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label || m.id}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {/* Decision Model (triage) */}
            <div className="mt-4 border-t border-border-seam pt-4">
              <div className="mb-1 flex items-center gap-1.5">
                <Sparkles className="size-3.5 text-timeline-accent" strokeWidth={1.75} />
                <h4 className="text-xs font-semibold text-foreground">Decision Model (triage)</h4>
              </div>
              <p className="mb-3 text-xs leading-relaxed text-subtle-foreground">
                Routes incoming messages to Topics, captures parked follow-ups, and optionally forks
                independent mid-turn requests via any OpenAI-compatible router.
              </p>

              <div className="mb-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
                {TRIAGE_MODES.map((opt) => {
                  const selected = triageMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setTriageModeState(opt.id)}
                      aria-pressed={selected}
                      className={cn(
                        "flex cursor-pointer flex-col gap-1 rounded-md border px-2.5 py-2 text-left transition-colors hover:bg-state-hover",
                        selected
                          ? "border-foreground/50 bg-surface-selected"
                          : "border-border-seam bg-background",
                      )}
                    >
                      <span className="text-xs font-medium text-foreground">{opt.label}</span>
                      <span className="text-[11px] leading-snug text-subtle-foreground">
                        {opt.desc}
                      </span>
                    </button>
                  );
                })}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs sm:col-span-2">
                  <span className="text-muted-foreground">Provider Preset</span>
                  <select
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:border-input focus:outline-none"
                    value={triagePreset}
                    onChange={(e) => applyDecisionPreset(e.target.value as DecisionPresetId)}
                  >
                    {DECISION_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex flex-col gap-1 text-xs sm:col-span-2">
                  <span className="text-muted-foreground">Endpoint URL</span>
                  <input
                    className="h-8 rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                    placeholder="https://openrouter.ai/api/v1/chat/completions"
                    value={triageEndpoint}
                    onChange={(e) => {
                      setTriageEndpoint(e.target.value);
                      setTriageTestMsg(null);
                    }}
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Model</span>
                  <input
                    className="h-8 rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                    placeholder="openai/gpt-4.1-nano"
                    value={triageModel}
                    onChange={(e) => {
                      setTriageModel(e.target.value);
                      setTriageTestMsg(null);
                    }}
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">API Key Env Var</span>
                  <input
                    className="h-8 rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                    placeholder="OPENROUTER_API_KEY"
                    value={triageApiKeyEnv}
                    onChange={(e) => setTriageApiKeyEnv(e.target.value)}
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs sm:col-span-2">
                  <div className="flex items-center justify-between">
                    <span className="text-muted-foreground">Confidence Threshold</span>
                    <span className="font-mono text-xs font-medium text-foreground tabular-nums">
                      {triageConfidence.toFixed(2)}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.5}
                    max={0.98}
                    step={0.01}
                    value={triageConfidence}
                    onChange={(e) => setTriageConfidence(Number(e.target.value))}
                    className="h-1.5 w-full cursor-pointer accent-foreground"
                  />
                  <div className="flex justify-between font-mono text-[10px] text-subtle-foreground">
                    <span>0.50 (more forks)</span>
                    <span>0.98 (strict)</span>
                  </div>
                </label>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button
                  variant="default"
                  size="sm"
                  disabled={savingTriage}
                  onClick={() => void saveDecisionConfig()}
                >
                  <Save className="size-3" />
                  <span>{savingTriage ? "Saving…" : "Save"}</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={testingTriage || !triageEndpoint.trim()}
                  onClick={() => void runTriageTest()}
                >
                  <RefreshCw className={cn("size-3", testingTriage && "animate-spin")} />
                  <span>{testingTriage ? "Testing…" : "Test Connection"}</span>
                </Button>
                {triageTestMsg && (
                  <span
                    className={cn(
                      "text-xs",
                      triageTestMsg.ok ? "text-success-foreground" : "text-destructive-text",
                    )}
                  >
                    {triageTestMsg.text}
                  </span>
                )}
              </div>
            </div>
          </Surface>

          {/* 3. Internal Monologue */}
          <Surface
            level="raised"
            bordered="all"
            radius="lg"
            padding="md"
            data-monologue-settings=""
          >
            <Stack gap="md">
              <Row justify="between" align="start" gap="md">
                <Stack gap="xs" className="min-w-0 flex-1">
                  <Text variant="heading" tone="heading" as="h3" className="text-sm font-medium">
                    Internal Monologue
                  </Text>
                  <Text variant="muted" tone="subtle" className="text-xs">
                    Day and night background supervisor maintaining /monologue/, checking delegated
                    projects, and capping autonomous loops.
                  </Text>
                </Stack>
                <Row gap="sm" align="center" className="shrink-0">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={monologueForm.enabled}
                    aria-label="Enable internal monologue"
                    onClick={() => updateMonologueField("enabled", !monologueForm.enabled)}
                    className={cn(
                      "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors",
                      monologueForm.enabled
                        ? "border-foreground/30 bg-foreground"
                        : "border-border bg-surface-recessed",
                    )}
                  >
                    <span
                      className={cn(
                        "inline-block size-3.5 rounded-full transition-transform",
                        monologueForm.enabled
                          ? "translate-x-4 bg-background"
                          : "translate-x-0.5 bg-muted-foreground",
                      )}
                    />
                  </button>
                </Row>
              </Row>

              {/* Live Status Strip */}
              <Surface
                level="recessed"
                bordered="all"
                radius="md"
                padding="sm"
                data-monologue-status-strip=""
              >
                <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
                  <Stack gap="none">
                    <Text variant="micro" tone="subtle">
                      Window
                    </Text>
                    <Row gap="xs" align="center" className="mt-0.5">
                      <StatusDot
                        tone={
                          monologueStatus?.enabled === false
                            ? "muted"
                            : monologueStatus?.activeWindow === "night"
                              ? "info"
                              : "success"
                        }
                      />
                      <Text variant="secondary" tone="heading" className="text-xs font-medium">
                        {monologueStatus?.activeWindow === "night" ? "Night" : "Day"}
                        {monologueStatus ? ` · ${monologueStatus.currentIntervalMinutes}m` : ""}
                      </Text>
                    </Row>
                  </Stack>

                  <Stack gap="none">
                    <Text variant="micro" tone="subtle">
                      Dispatch slots
                    </Text>
                    <Text
                      variant="secondary"
                      tone="heading"
                      tabular
                      className="mt-0.5 text-xs font-medium"
                    >
                      {monologueStatus
                        ? `${monologueStatus.activeDispatches} / ${monologueStatus.maxConcurrentDispatches}`
                        : `0 / ${monologueForm.maxConcurrentDispatches}`}
                    </Text>
                  </Stack>

                  <Stack gap="none">
                    <Text variant="micro" tone="subtle">
                      Due now
                    </Text>
                    <Text
                      variant="secondary"
                      tone="heading"
                      tabular
                      className="mt-0.5 text-xs font-medium"
                    >
                      {monologueStatus
                        ? monologueStatus.dueJobs.length +
                          monologueStatus.dueDelegatedProjects.length
                        : 0}
                      {monologueStatus?.awaitingSettle.length
                        ? ` (${monologueStatus.awaitingSettle.length} settling)`
                        : ""}
                    </Text>
                  </Stack>

                  <Stack gap="none">
                    <Text variant="micro" tone="subtle">
                      Last run
                    </Text>
                    <Text
                      variant="secondary"
                      tone="heading"
                      tabular
                      className="mt-0.5 text-xs font-medium"
                    >
                      {formatMonologueTimestamp(
                        monologueStatus?.lastRun?.completedAt ??
                          monologueStatus?.lastRun?.createdAt,
                      )}
                    </Text>
                  </Stack>
                </div>
              </Surface>

              {/* Dynamic Day / Night Cadence */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Day interval (min)</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="Day interval (minutes)"
                    value={monologueForm.dayIntervalMinutes}
                    onChange={(e) => updateMonologueField("dayIntervalMinutes", e.target.value)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground tabular-nums focus:border-input focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Night interval (min)</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="Night interval (minutes)"
                    value={monologueForm.nightIntervalMinutes}
                    onChange={(e) => updateMonologueField("nightIntervalMinutes", e.target.value)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground tabular-nums focus:border-input focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Day start hour (0–23)</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="Day start hour"
                    value={monologueForm.dayStartHour}
                    onChange={(e) => updateMonologueField("dayStartHour", e.target.value)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground tabular-nums focus:border-input focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Day end hour (0–23)</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="Day end hour"
                    value={monologueForm.dayEndHour}
                    onChange={(e) => updateMonologueField("dayEndHour", e.target.value)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground tabular-nums focus:border-input focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Max concurrent dispatches</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="Max concurrent dispatches"
                    value={monologueForm.maxConcurrentDispatches}
                    onChange={(e) =>
                      updateMonologueField("maxConcurrentDispatches", e.target.value)
                    }
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground tabular-nums focus:border-input focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Timezone (IANA, optional)</span>
                  <input
                    type="text"
                    aria-label="Timezone (IANA)"
                    placeholder={monologueStatus?.effectiveTimezone || "Host local"}
                    value={monologueForm.timezone}
                    onChange={(e) => updateMonologueField("timezone", e.target.value)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                  />
                </label>
              </div>

              <Row gap="xs" wrap align="center">
                <Button
                  variant="default"
                  size="sm"
                  disabled={savingMonologue}
                  onClick={() => void saveMonologueConfig()}
                >
                  <Save className="size-3" />
                  <span>{savingMonologue ? "Saving…" : "Save"}</span>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={runningMonologue}
                  onClick={() => void runMonologueNow()}
                >
                  <RefreshCw className={cn("size-3", runningMonologue && "animate-spin")} />
                  <span>{runningMonologue ? "Starting…" : "Run now"}</span>
                </Button>
                {monologueMsg && (
                  <Text
                    variant="micro"
                    tone={monologueMsg.ok ? "muted" : "danger"}
                    role={monologueMsg.ok ? "status" : "alert"}
                  >
                    {monologueMsg.text}
                  </Text>
                )}
              </Row>

              {/* Compact Live Roster Summary */}
              <Stack gap="xs" className="border-t border-border-hairline pt-3">
                <Row justify="between" align="center" gap="sm">
                  <Text variant="micro" tone="subtle" className="font-medium">
                    Roster jobs
                    {haltedLoopCount > 0 ? (
                      <Text as="span" variant="micro" tone="danger">
                        {` · ${haltedLoopCount} halted`}
                      </Text>
                    ) : null}
                  </Text>
                  <ActionButton
                    variant="ghost"
                    size="xs"
                    onClick={() => openWiki("/monologue/roster.md")}
                  >
                    <BookOpen className="size-3" />
                    <span>Open roster</span>
                  </ActionButton>
                </Row>

                {monologueRosterRows.length > 0 ? (
                  <Surface
                    level="recessed"
                    bordered="all"
                    radius="md"
                    padding="none"
                    className="divide-y divide-border-hairline"
                  >
                    {monologueRosterRows.map((row) => (
                      <Stack key={row.key} gap="none" className="px-2.5 py-1.5">
                        <Row justify="between" align="center" gap="sm">
                          <Row gap="xs" align="center" className="min-w-0 flex-1">
                            <StatusDot
                              tone={
                                row.state === "halted"
                                  ? "danger"
                                  : row.state === "active"
                                    ? "success"
                                    : row.state === "backoff"
                                      ? "warning"
                                      : row.state === "due"
                                        ? "info"
                                        : "muted"
                              }
                            />
                            <Text
                              variant="secondary"
                              tone="heading"
                              className="truncate font-mono text-[11.5px]"
                            >
                              {row.key}
                            </Text>
                          </Row>
                          <Row gap="sm" align="center" className="shrink-0">
                            {row.adHoc && <Badge variant="muted">Ad-hoc</Badge>}
                            {row.priority && (
                              <Badge variant="muted" className="tabular-nums">
                                {row.priority}
                              </Badge>
                            )}
                            {row.state === "halted" ? (
                              <ActionButton
                                variant="secondary"
                                size="xs"
                                disabled={resumingLoopKey === (row.loopKey ?? row.key)}
                                aria-label={`Resume ${row.key}`}
                                onClick={() => void resumeHaltedLoop(row.loopKey ?? row.key)}
                              >
                                <span>
                                  {resumingLoopKey === (row.loopKey ?? row.key)
                                    ? "Resuming…"
                                    : "Resume"}
                                </span>
                              </ActionButton>
                            ) : (
                              <Text
                                variant="micro"
                                tone="subtle"
                                className="w-16 text-right tabular-nums"
                              >
                                {row.cadence}
                              </Text>
                            )}
                            <Text
                              variant="micro"
                              tone={row.state === "halted" ? "danger" : "muted"}
                              className="w-12 text-right capitalize"
                            >
                              {row.state}
                            </Text>
                          </Row>
                        </Row>
                        {row.state === "halted" && row.haltReason ? (
                          <Text
                            variant="micro"
                            tone="muted"
                            className="mt-0.5 line-clamp-2 pl-3.5 text-[11px] leading-snug"
                            title={row.haltReason}
                          >
                            {`${row.loopRounds ?? 2} failed rounds · ${row.haltReason}`}
                          </Text>
                        ) : null}
                      </Stack>
                    ))}
                  </Surface>
                ) : (
                  <Text variant="micro" tone="subtle">
                    No standing roster jobs loaded yet. Edit /monologue/roster.md in Wiki.
                  </Text>
                )}
              </Stack>
            </Stack>
          </Surface>

          {/* 3a. Notifications — single unified section (push-notifications extension) */}
          <Surface
            level="raised"
            bordered="all"
            radius="lg"
            padding="md"
            data-notifications-settings=""
          >
            <Stack gap="md">
              <Stack gap="xs">
                <Text as="h3" variant="heading" tone="heading" className="text-sm font-medium">
                  Notifications
                </Text>
                <Text variant="muted" tone="subtle" className="text-xs">
                  Decisions, approvals, secrets, and notices appear above the composer. Push
                  channels (APNs, webhooks, and commands) follow these rules.
                </Text>
              </Stack>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Minimum push level</span>
                  <select
                    aria-label="Minimum push level"
                    value={pushForm.minSeverity}
                    onChange={(e) =>
                      updatePushField(
                        "minSeverity",
                        e.target.value as PushNotificationsFormState["minSeverity"],
                      )
                    }
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:border-input focus:outline-none"
                  >
                    <option value="info">All notices (info)</option>
                    <option value="warn">Warnings &amp; urgent</option>
                    <option value="urgent">Urgent only</option>
                  </select>
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Cooldown (seconds)</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="Notification cooldown seconds"
                    value={pushForm.cooldownSec}
                    onChange={(e) => updatePushField("cooldownSec", e.target.value)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground tabular-nums focus:border-input focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Quiet hours start</span>
                  <input
                    type="time"
                    aria-label="Quiet hours start"
                    value={pushForm.quietStart}
                    onChange={(e) => updatePushField("quietStart", e.target.value)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground tabular-nums focus:border-input focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Quiet hours end</span>
                  <input
                    type="time"
                    aria-label="Quiet hours end"
                    value={pushForm.quietEnd}
                    onChange={(e) => updatePushField("quietEnd", e.target.value)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground tabular-nums focus:border-input focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Webhook URL (optional)</span>
                  <input
                    type="url"
                    aria-label="Notification webhook URL"
                    placeholder="https://..."
                    value={pushForm.webhookUrl}
                    onChange={(e) => updatePushField("webhookUrl", e.target.value)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                  />
                </label>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="text-muted-foreground">Alert command (optional)</span>
                  <input
                    type="text"
                    aria-label="Notification alert command"
                    placeholder="notify-send"
                    value={pushForm.command}
                    onChange={(e) => updatePushField("command", e.target.value)}
                    className="h-8 rounded-md border border-border bg-background px-2.5 font-mono text-xs text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                  />
                </label>
              </div>

              <Row justify="between" align="center" gap="md">
                <Stack gap="none" className="min-w-0 flex-1">
                  <Text variant="secondary" tone="heading" className="text-xs font-medium">
                    Terminal bell
                  </Text>
                  <Text variant="micro" tone="subtle">
                    Ring the terminal bell when an urgent item arrives.
                  </Text>
                </Stack>
                <button
                  type="button"
                  role="switch"
                  aria-checked={pushForm.bell}
                  aria-label="Ring terminal bell on urgent notifications"
                  onClick={() => updatePushField("bell", !pushForm.bell)}
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors",
                    pushForm.bell
                      ? "border-foreground/30 bg-foreground"
                      : "border-border bg-surface-recessed",
                  )}
                >
                  <span
                    className={cn(
                      "inline-block size-3.5 rounded-full transition-transform",
                      pushForm.bell
                        ? "translate-x-4 bg-background"
                        : "translate-x-0.5 bg-muted-foreground",
                    )}
                  />
                </button>
              </Row>

              <Text variant="micro" tone="subtle">
                Quiet hours pause non-urgent pushes. Approvals always come through.
              </Text>

              <Row gap="xs" wrap align="center">
                <Button
                  variant="default"
                  size="sm"
                  disabled={savingPush}
                  onClick={() => void savePushNotificationsConfig()}
                >
                  <Save className="size-3" />
                  <span>{savingPush ? "Saving…" : "Save"}</span>
                </Button>
                {pushMsg && (
                  <Text
                    variant="micro"
                    tone={pushMsg.ok ? "muted" : "danger"}
                    role={pushMsg.ok ? "status" : "alert"}
                  >
                    {pushMsg.text}
                  </Text>
                )}
              </Row>
            </Stack>
          </Surface>

          {/* 3b. Agent Replies */}
          <Surface
            level="raised"
            bordered="all"
            radius="lg"
            padding="md"
            data-agent-replies-settings=""
          >
            <Stack gap="md">
              <Row justify="between" align="start" gap="md">
                <Stack gap="xs" className="min-w-0 flex-1">
                  <Text as="h3" variant="heading" tone="heading" className="text-sm font-medium">
                    Agent Replies
                  </Text>
                  <Text variant="muted" tone="subtle">
                    Show compact What next? (::next) cards with tap-to-draft replies, follow-up
                    requests, and side catches on Main and interactive Branches.
                  </Text>
                </Stack>
                <button
                  type="button"
                  role="switch"
                  aria-checked={nextRowEnabled}
                  aria-label="What next? (::next) cards"
                  disabled={savingNextRow}
                  onClick={() => void toggleNextRow()}
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:opacity-60",
                    nextRowEnabled
                      ? "border-foreground/30 bg-foreground"
                      : "border-border bg-surface-recessed",
                  )}
                >
                  <span
                    className={cn(
                      "inline-block size-3.5 rounded-full transition-transform",
                      nextRowEnabled
                        ? "translate-x-4 bg-background"
                        : "translate-x-0.5 bg-muted-foreground",
                    )}
                  />
                </button>
              </Row>
              {nextRowMsg ? (
                <Text variant="muted" tone={nextRowMsg.ok ? "muted" : "danger"}>
                  {nextRowMsg.text}
                </Text>
              ) : null}

              <Stack
                gap="sm"
                className="border-t border-border-seam pt-3"
                data-reactions-settings=""
              >
                <Row justify="between" align="center" gap="sm">
                  <Stack gap="none" className="min-w-0 flex-1">
                    <Text variant="body" tone="heading" className="text-xs font-semibold">
                      Emoji Reactions
                    </Text>
                    <Text variant="micro" tone="subtle">
                      Up to {MAX_EMOJI_REACTIONS} &ldquo;emoji label&rdquo; items separated by
                      commas or lines. Leave blank to hide reaction buttons.
                    </Text>
                  </Stack>
                  <ActionButton
                    variant="ghost"
                    size="xs"
                    disabled={reactionsPrefs.emojiItems === DEFAULT_EMOJI_ITEMS}
                    onClick={() => {
                      setReactionsPrefs({ emojiItems: DEFAULT_EMOJI_ITEMS });
                      notify("Reset emoji reactions to defaults");
                    }}
                  >
                    Reset defaults
                  </ActionButton>
                </Row>

                <label className="flex flex-col gap-1 text-xs">
                  <span className="sr-only">Emoji reaction list</span>
                  <textarea
                    rows={2}
                    data-reactions-input=""
                    aria-label="Emoji reactions list"
                    value={reactionsPrefs.emojiItems}
                    placeholder={DEFAULT_EMOJI_ITEMS}
                    onChange={(e) => setReactionsPrefs({ emojiItems: e.target.value })}
                    className="min-h-[48px] resize-y rounded-md border border-border bg-background px-2.5 py-1.5 text-xs leading-relaxed text-foreground placeholder:text-subtle-foreground focus:border-input focus:outline-none"
                  />
                </label>

                {parsedReactions.length > 0 ? (
                  <Row gap="xs" wrap align="center" data-reactions-preview="">
                    {parsedReactions.map((item) => (
                      <Surface
                        key={item.key}
                        level="recessed"
                        bordered="all"
                        radius="sm"
                        padding="none"
                        className="inline-flex h-6 items-center gap-1 px-2 text-xs text-foreground"
                        title={item.text}
                      >
                        <span aria-hidden="true">{item.emoji}</span>
                        {item.label ? <Text variant="micro">{item.label}</Text> : null}
                      </Surface>
                    ))}
                  </Row>
                ) : (
                  <Text variant="micro" tone="subtle">
                    Reaction buttons are hidden while the list is empty.
                  </Text>
                )}

                <Stack gap="xs" className="pt-1">
                  {(
                    [
                      {
                        key: "showInSelectionMenu" as const,
                        label: "Show in text selection toolbar",
                        desc: "Quick emoji buttons right next to Quote when highlighting text",
                      },
                      {
                        key: "showInAssistantBar" as const,
                        label: "Show under assistant messages",
                        desc: "Insert an emoji-response pill tied to the reply",
                      },
                    ] as const
                  ).map((opt) => {
                    const checked = reactionsPrefs[opt.key];
                    return (
                      <Row key={opt.key} justify="between" align="center" gap="md" className="py-1">
                        <Stack gap="none" className="min-w-0 flex-1">
                          <Text variant="secondary" tone="default" className="text-xs font-medium">
                            {opt.label}
                          </Text>
                          <Text variant="micro" tone="subtle">
                            {opt.desc}
                          </Text>
                        </Stack>
                        <button
                          type="button"
                          role="switch"
                          data-reactions-toggle={opt.key}
                          aria-checked={checked}
                          aria-label={opt.label}
                          onClick={() => setReactionsPrefs({ [opt.key]: !checked })}
                          className={cn(
                            "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors",
                            checked
                              ? "border-foreground/30 bg-foreground"
                              : "border-border bg-surface-recessed",
                          )}
                        >
                          <span
                            className={cn(
                              "inline-block size-3.5 rounded-full transition-transform",
                              checked
                                ? "translate-x-4 bg-background"
                                : "translate-x-0.5 bg-muted-foreground",
                            )}
                          />
                        </button>
                      </Row>
                    );
                  })}
                </Stack>
              </Stack>
            </Stack>
          </Surface>

          {/* 4. Providers */}
          <div ref={providersRef} className="scroll-mt-4">
            <Surface level="raised" bordered="all" radius="lg" padding="md">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-medium text-foreground">Providers</h3>
                  {providerUpdateCount > 0 && (
                    <span
                      data-providers-update-summary=""
                      className="text-[11px] font-medium text-[var(--sem-info)] tabular-nums"
                    >
                      {providerUpdateCount} {providerUpdateCount === 1 ? "update" : "updates"}{" "}
                      available
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    variant="ghost"
                    size="xs"
                    disabled={checkingUpdates}
                    onClick={() => void handleCheckProviderUpdates()}
                    title="Refresh providers and check installed CLI versions for updates"
                  >
                    <RefreshCw className={cn("size-3", checkingUpdates && "animate-spin")} />
                    <span>{checkingUpdates ? "Checking…" : "Check updates"}</span>
                  </Button>
                  <Button
                    variant={catalogOpen ? "outline" : "ghost"}
                    size="xs"
                    data-add-provider-btn=""
                    onClick={() => setCatalogOpen((cur) => !cur)}
                    title="Browse native CLIs and ACP Registry"
                  >
                    <Plus className="size-3" />
                    <span>Add provider</span>
                  </Button>
                </div>
              </div>

              {providerUpdatesError && (
                <div
                  data-providers-update-error=""
                  className="mb-2.5 rounded-md border border-border-seam bg-surface-recessed px-2.5 py-1.5 text-[11px] text-destructive-foreground"
                >
                  Could not check provider updates: {providerUpdatesError}
                </div>
              )}

              <div className="flex flex-col gap-2">
                {providers.map((p) => {
                  const cfg = providersConfig[p.id];
                  const enabled =
                    typeof cfg?.enabled === "boolean" ? cfg.enabled : (p.enabled ?? true);
                  const badge = providerHealthBadge(p, enabled);
                  const pModels = models[p.id] ?? [];
                  const overrideModel =
                    typeof cfg?.defaultModel === "string"
                      ? cfg.defaultModel
                      : (p.defaultModel ?? "");
                  const loginCmd = defaultLoginCommand(p);
                  const isNotInstalled = badge.label === "Not installed";
                  const showLogin = openLoginId === p.id || badge.label === "Needs login";
                  const providerLabel = formatProviderLabel(p.id, p.displayName);
                  const upd = updatesByProviderId[p.id];
                  const hasUpdate = Boolean(p.updateAvailable || upd?.updateAvailable);
                  const latestVer = p.latestVersion ?? upd?.latestVersion;
                  const isUpdating = updatingProviderId === p.id;
                  const updateError = providerUpdateErrors[p.id];

                  return (
                    <div
                      key={p.id}
                      data-provider-row={p.id}
                      className="rounded-md border border-border-seam bg-background p-3"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-foreground">
                          {providerLabel}
                        </span>
                        <Badge variant={badge.variant}>{badge.label}</Badge>
                        {p.health.version && (
                          <span className="font-mono text-[11px] text-subtle-foreground tabular-nums">
                            v{p.health.version}
                            {hasUpdate && latestVer ? (
                              <span className="ml-1 text-[var(--sem-info)]">→ v{latestVer}</span>
                            ) : null}
                          </span>
                        )}

                        <div className="ml-auto flex items-center gap-2">
                          {!isNotInstalled && hasUpdate && (
                            <Button
                              variant="default"
                              size="xs"
                              data-update-provider-btn={p.id}
                              disabled={Boolean(updatingProviderId)}
                              onClick={() => void handleUpdateProvider(p.id)}
                            >
                              {isUpdating ? (
                                <RefreshCw className="size-3 animate-spin" />
                              ) : (
                                <ArrowUpCircle className="size-3" />
                              )}
                              <span>{isUpdating ? "Updating…" : "Update"}</span>
                            </Button>
                          )}

                          {!isNotInstalled && (
                            <Button
                              variant="ghost"
                              size="xs"
                              className="h-6 px-1.5 text-[11px]"
                              onClick={() => setOpenLoginId((cur) => (cur === p.id ? null : p.id))}
                            >
                              <KeyRound className="size-3" />
                              <span>Login / Auth</span>
                            </Button>
                          )}

                          <button
                            type="button"
                            role="switch"
                            aria-checked={enabled}
                            aria-label={`Enable ${providerLabel}`}
                            onClick={() => void updateProviderSetting(p.id, { enabled: !enabled })}
                            className={cn(
                              "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors",
                              enabled
                                ? "border-foreground/30 bg-foreground"
                                : "border-border bg-surface-recessed",
                            )}
                          >
                            <span
                              className={cn(
                                "inline-block size-3.5 rounded-full transition-transform",
                                enabled
                                  ? "translate-x-4 bg-background"
                                  : "translate-x-0.5 bg-muted-foreground",
                              )}
                            />
                          </button>
                        </div>
                      </div>

                      {updateError && (
                        <div className="mt-2 rounded-md border border-border-seam bg-surface-recessed px-2.5 py-1.5 text-[11px] text-destructive-foreground">
                          {updateError}
                        </div>
                      )}

                      {enabled && (
                        <div className="mt-2.5 flex flex-wrap items-center gap-2">
                          <span className="text-[11px] text-muted-foreground">Default model</span>
                          {pModels.length > 0 ? (
                            <select
                              className="h-7 min-w-[180px] flex-1 rounded-md border border-border bg-surface-raised px-2 text-xs text-foreground focus:border-input focus:outline-none"
                              value={overrideModel}
                              onChange={(e) =>
                                void updateProviderSetting(p.id, { defaultModel: e.target.value })
                              }
                            >
                              <option value="">Provider default</option>
                              {pModels.map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.label || m.id}
                                </option>
                              ))}
                            </select>
                          ) : (
                            <ProviderDefaultModelInput
                              providerId={p.id}
                              value={overrideModel}
                              onCommit={(nextVal) =>
                                updateProviderSetting(p.id, { defaultModel: nextVal })
                              }
                            />
                          )}
                        </div>
                      )}

                      {isNotInstalled && (
                        <div className="mt-2.5 rounded-md border border-border-seam bg-surface-recessed px-2.5 py-2 text-[11px] leading-relaxed text-muted-foreground">
                          {p.health.message?.trim() ||
                            `Install the ${providerLabel} CLI on your PATH, then refresh provider status.`}
                        </div>
                      )}

                      {!isNotInstalled && showLogin && (
                        <div className="mt-2.5 flex items-center justify-between gap-2 rounded-md border border-border-seam bg-surface-recessed px-2.5 py-1.5">
                          <div className="min-w-0 flex-1">
                            {p.health.message && (
                              <div className="mb-0.5 text-[11px] text-muted-foreground">
                                {p.health.message}
                              </div>
                            )}
                            <code className="block truncate font-mono text-[11px] text-foreground">
                              {loginCmd}
                            </code>
                          </div>
                          <Button
                            variant="outline"
                            size="xs"
                            className="h-6 shrink-0"
                            onClick={() => void copyCommand(loginCmd)}
                          >
                            {copiedCmd === loginCmd ? (
                              <>
                                <Check className="size-3 text-success-foreground" />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="size-3" />
                                <span>Copy</span>
                              </>
                            )}
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}

                {providers.length === 0 && (
                  <div className="text-xs text-subtle-foreground">
                    No providers reported by fkd yet.
                  </div>
                )}
              </div>

              {(catalogOpen || providers.length === 0) && (
                <ProviderCatalogSection
                  defaultFilter={providers.length > 0 ? "available" : "all"}
                  onClose={providers.length > 0 ? () => setCatalogOpen(false) : undefined}
                />
              )}
            </Surface>
          </div>

          {/* 4. Extensions Management (M1a Slices 3-4) */}
          <ExtensionsSettingsSection />

          {/* 5. Connection & Multi-Server Profiles + Mobile Pairing */}
          <ConnectionSettingsSection
            ref={connectionRef}
            connDotTone={connDotTone}
            connHostLabel={connHostLabel}
            connStatusLabel={connStatusLabel}
            connLatencyMs={connLatencyMs}
            connLatestSeq={connLatestSeq}
            connBaseUrl={connBaseUrl}
          />

          {/* 6. Dictation Microphone */}
          <Surface
            id="settings-dictation-mic"
            level="raised"
            bordered="all"
            radius="lg"
            padding="md"
          >
            <div className="mb-2 flex items-center gap-1.5">
              <Mic className="size-3.5 text-muted-foreground" strokeWidth={1.75} />
              <h3 className="text-sm font-medium text-foreground">Dictation</h3>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs">
                <span className="text-muted-foreground">Recording Microphone</span>
                <select
                  data-settings-dictation-select=""
                  value={dictationDeviceId}
                  onChange={(e) => {
                    setSelectedDictationDevice(e.target.value);
                    notify("Saved dictation microphone");
                  }}
                  className="h-8 rounded-md border border-border bg-background px-2.5 text-xs text-foreground focus:border-input focus:outline-none"
                >
                  <option value="">System default</option>
                  {dictationDevices
                    .filter((d) => d.deviceId !== "" && d.deviceId !== "default")
                    .map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label}
                      </option>
                    ))}
                  {dictationDeviceId !== "" &&
                    !dictationDevices.some((d) => d.deviceId === dictationDeviceId) && (
                      <option value={dictationDeviceId}>Saved microphone (disconnected)</option>
                    )}
                </select>
              </label>
              <Button
                variant="outline"
                size="sm"
                className="mt-4 shrink-0"
                onClick={() => void refreshAudioInputDevices()}
              >
                <RefreshCw className="size-3" />
                <span>Refresh</span>
              </Button>
            </div>
            <p className="mt-2 text-[11px] text-subtle-foreground">
              Falls back automatically to the system default if the saved device is unplugged.
            </p>
          </Surface>

          {/* 7. settings.json File Editor (Human & Agent Shared File) */}
          <Surface level="raised" bordered="all" radius="lg" padding="md">
            <button
              type="button"
              onClick={() => setRawExpanded((v) => !v)}
              aria-expanded={rawExpanded}
              className="flex w-full cursor-pointer items-center gap-2 text-left"
            >
              {rawExpanded ? (
                <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
              ) : (
                <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" />
              )}
              <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-medium text-foreground">settings.json File Editor</h3>
                <div className="truncate font-mono text-[11px] text-subtle-foreground">
                  {settingsPath || "~/.config/pitchfork/settings.json"}
                </div>
              </div>
              <span className="shrink-0 text-[11px] text-subtle-foreground">
                {rawExpanded ? "Hide" : "Edit raw JSONC"}
              </span>
            </button>

            {rawExpanded && (
              <div className="mt-3">
                <p className="mb-2 text-[11.5px] text-subtle-foreground">
                  Direct view of the shared daemon configuration file edited by both you and agents.
                </p>
                <textarea
                  className={cn(
                    "min-h-[240px] w-full resize-y rounded-md border bg-surface-recessed p-3 font-mono text-xs leading-relaxed text-foreground focus:outline-none",
                    rawValidationError
                      ? "border-destructive focus:border-destructive"
                      : "border-border focus:border-input",
                  )}
                  rows={13}
                  spellCheck={false}
                  value={rawJson}
                  onChange={(e) => {
                    setRawJson(e.target.value);
                    setRawServerErrors([]);
                  }}
                />

                {rawValidationError && (
                  <div className="mt-1.5 rounded-md border border-surface-destructive-border bg-surface-destructive px-2.5 py-1.5 font-mono text-[11px] text-destructive-text">
                    Syntax error: {rawValidationError}
                  </div>
                )}

                {rawServerErrors.length > 0 && (
                  <div className="mt-1.5 rounded-md border border-surface-destructive-border bg-surface-destructive px-2.5 py-1.5 font-mono text-[11px] text-destructive-text">
                    {rawServerErrors.map((msg) => (
                      <div key={msg}>{msg}</div>
                    ))}
                  </div>
                )}

                <div className="mt-2.5 flex items-center justify-end gap-2">
                  <Button variant="outline" size="sm" onClick={() => void loadRawSettings()}>
                    <RefreshCw className="size-3" />
                    <span>Reload</span>
                  </Button>
                  <Button
                    variant="default"
                    size="sm"
                    disabled={Boolean(rawValidationError) || savingRaw}
                    onClick={() => void saveJson()}
                  >
                    <Save className="size-3" />
                    <span>{savingRaw ? "Saving…" : "Save settings.json"}</span>
                  </Button>
                </div>
              </div>
            )}
          </Surface>

          {/* 7. Keyboard Shortcuts */}
          <Surface level="raised" bordered="all" radius="lg" padding="md">
            <h3 className="mb-2.5 text-sm font-medium text-foreground">Keyboard Shortcuts</h3>
            <div className="divide-y divide-border-seam">
              {SHORTCUTS.map(([keys, desc]) => (
                <div key={keys} className="flex items-center justify-between gap-3 py-1.5 text-xs">
                  <span className="text-muted-foreground">{desc}</span>
                  <kbd className="rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                    {keys}
                  </kbd>
                </div>
              ))}
            </div>
          </Surface>
        </div>
      </div>
    </div>
  );
}

export default SettingsTab;
