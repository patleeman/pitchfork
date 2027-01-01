import { describe, expect, it } from "vitest";
import { FkdClient } from "../src/lib/api";
import type { Transport } from "../src/lib/transport";
import type { MonologueStatusResponse } from "../src/lib/types";
import {
  buildMonologueConfigPatch,
  buildMonologueRosterSummary,
  buildPushNotificationsPatch,
  extractMonologueConfig,
  extractPushNotificationsConfig,
  mergeMonologueFormPreservingDirty,
  validateMonologueForm,
  validatePushNotificationsForm,
} from "../src/tabs/SettingsTab";

function sampleStatus(overrides: Partial<MonologueStatusResponse> = {}): MonologueStatusResponse {
  return {
    enabled: true,
    running: false,
    activeThreadId: null,
    activeWindow: "day",
    currentIntervalMinutes: 20,
    nextWakeAt: "2026-12-31T14:20:00.000Z",
    dayIntervalMinutes: 20,
    nightIntervalMinutes: 120,
    dayStartHour: 8,
    dayEndHour: 22,
    timezone: "UTC",
    effectiveTimezone: "UTC",
    maxAmbientPerDay: 4,
    ambientCooldownMinutes: 45,
    ambientSurfacedToday: 1,
    maxConcurrentDispatches: 3,
    activeDispatches: 1,
    freeSlots: 2,
    presentAndIdle: true,
    ambientEligible: true,
    queuedPillCount: 0,
    jobs: [
      {
        jobKey: "chief-of-staff",
        lastDispatchedAt: "2026-12-31T13:45:00.000Z",
        lastCompletedAt: "2026-12-31T13:47:00.000Z",
        lastOutcome: "ok",
        consecutiveFailures: 0,
        activeThreadId: null,
        backoffUntil: null,
        lastSummary: "Healthy",
        updatedAt: "2026-12-31T13:47:00.000Z",
      },
      {
        jobKey: "project-health",
        lastDispatchedAt: "2026-12-31T13:55:00.000Z",
        lastCompletedAt: null,
        lastOutcome: null,
        consecutiveFailures: 0,
        activeThreadId: "thr_active_01",
        backoffUntil: null,
        lastSummary: "Checking repo",
        updatedAt: "2026-12-31T13:55:00.000Z",
      },
      {
        jobKey: "flaky-job",
        lastDispatchedAt: "2026-12-31T13:00:00.000Z",
        lastCompletedAt: "2026-12-31T13:01:00.000Z",
        lastOutcome: "failed",
        consecutiveFailures: 2,
        activeThreadId: null,
        backoffUntil: new Date(Date.now() + 30 * 60_000).toISOString(),
        lastSummary: "Retry later",
        updatedAt: "2026-12-31T13:01:00.000Z",
      },
    ],
    dueJobs: [
      {
        key: "chief-of-staff",
        priority: "P0",
        cadence: "every_wake",
        intervalMinutes: null,
        role: "supervisor",
        paused: false,
        prompt: "Check stalled threads.",
        rawLine: "- [P0 | every_wake | key:chief-of-staff] Check stalled threads.",
      },
    ],
    dueDelegatedProjects: [],
    awaitingSettle: [],
    lastRun: null,
    recentRuns: [],
    recentNotRelevant: [],
    settings: {
      quietHoursStart: "12:00",
      quietHoursEnd: "13:00",
    },
    ...overrides,
  };
}

describe("Internal Monologue settings helpers", () => {
  it("extracts defaults and merges settings.extensions.monologue with live status", () => {
    expect(extractMonologueConfig(undefined)).toEqual({
      enabled: true,
      dayIntervalMinutes: "20",
      nightIntervalMinutes: "120",
      dayStartHour: "8",
      dayEndHour: "22",
      quietHoursStart: "",
      quietHoursEnd: "",
      timezone: "",
      maxConcurrentDispatches: "3",
    });

    expect(
      extractMonologueConfig(
        {
          extensions: {
            monologue: {
              enabled: false,
              dayIntervalMinutes: 30,
              nightIntervalMinutes: 180,
              quietHoursStart: " 12:30 ",
              quietHoursEnd: " 13:30 ",
              timezone: " America/New_York ",
              maxConcurrentDispatches: 4,
              maxAmbientPerDay: 6,
              ambientCooldownMinutes: 60,
            },
          },
        },
        sampleStatus({
          enabled: true,
          dayIntervalMinutes: 15,
          timezone: "UTC",
        }),
      ),
    ).toEqual({
      enabled: true,
      dayIntervalMinutes: "15",
      nightIntervalMinutes: "120",
      dayStartHour: "8",
      dayEndHour: "22",
      quietHoursStart: "12:00",
      quietHoursEnd: "13:00",
      timezone: "UTC",
      maxConcurrentDispatches: "3",
    });
  });

  it("preserves dirty edited fields when merging async status updates", () => {
    const current = {
      ...extractMonologueConfig(undefined),
      dayIntervalMinutes: "35",
      quietHoursStart: "21:30",
      enabled: false,
    };
    const incoming = extractMonologueConfig(
      undefined,
      sampleStatus({ enabled: true, dayIntervalMinutes: 20, nightIntervalMinutes: 90 }),
    );
    expect(
      mergeMonologueFormPreservingDirty(
        current,
        incoming,
        new Set(["dayIntervalMinutes", "quietHoursStart", "enabled"]),
      ),
    ).toMatchObject({
      enabled: false,
      dayIntervalMinutes: "35",
      nightIntervalMinutes: "90",
      quietHoursStart: "21:30",
      quietHoursEnd: "13:00",
    });
  });

  it("strictly validates whole integers, rejecting empty strings and decimals", () => {
    const valid = extractMonologueConfig(undefined);
    expect(validateMonologueForm(valid)).toBeNull();
    expect(validateMonologueForm({ ...valid, dayIntervalMinutes: "" })).toMatch(/whole number/);
    expect(validateMonologueForm({ ...valid, dayIntervalMinutes: "12.5" })).toMatch(/whole number/);
    expect(validateMonologueForm({ ...valid, dayIntervalMinutes: "4" })).toMatch(/Day interval/);
    expect(validateMonologueForm({ ...valid, nightIntervalMinutes: "10" })).toMatch(
      /Night interval/,
    );
    expect(validateMonologueForm({ ...valid, dayStartHour: "   " })).toMatch(/whole number/);
    expect(validateMonologueForm({ ...valid, dayStartHour: "24" })).toMatch(/Day start hour/);
    expect(validateMonologueForm({ ...valid, dayEndHour: "-1" })).toMatch(/Day end hour/);
    expect(validateMonologueForm({ ...valid, quietHoursStart: "12:00" })).toMatch(/both quiet/);
    expect(
      validateMonologueForm({ ...valid, quietHoursStart: "25:00", quietHoursEnd: "06:00" }),
    ).toMatch(/HH:MM/);
    expect(
      validateMonologueForm({ ...valid, quietHoursStart: "12:00", quietHoursEnd: "13:00" }),
    ).toBeNull();
    expect(validateMonologueForm({ ...valid, timezone: "Mars/Olympus_Mons" })).toMatch(/IANA/);
    expect(validateMonologueForm({ ...valid, timezone: "America/New_York" })).toBeNull();
    expect(validateMonologueForm({ ...valid, maxConcurrentDispatches: "2.5" })).toMatch(
      /whole number/,
    );
    expect(validateMonologueForm({ ...valid, maxConcurrentDispatches: "9" })).toMatch(/1 and 8/);
  });

  it("builds valid trimmed patches and rejects invalid forms", () => {
    expect(
      buildMonologueConfigPatch({
        enabled: false,
        dayIntervalMinutes: " 15 ",
        nightIntervalMinutes: "180",
        dayStartHour: "7",
        dayEndHour: "23",
        quietHoursStart: " 22:00 ",
        quietHoursEnd: " 06:00 ",
        timezone: " UTC ",
        maxConcurrentDispatches: "4",
      }),
    ).toEqual({
      enabled: false,
      dayIntervalMinutes: 15,
      nightIntervalMinutes: 180,
      dayStartHour: 7,
      dayEndHour: 23,
      quietHoursStart: "22:00",
      quietHoursEnd: "06:00",
      timezone: "UTC",
      maxConcurrentDispatches: 4,
    });
    expect(() =>
      buildMonologueConfigPatch({
        ...extractMonologueConfig(undefined),
        dayIntervalMinutes: "12.5",
      }),
    ).toThrow(/whole number/);
  });

  it("summarizes canonical roster jobs with priority/cadence, keeps live ad-hoc jobs, and drops settled one-offs", () => {
    // Fallback when talking to an older daemon without rosterJobs:
    // Never mislabel active/backoff jobs as Ad-hoc when roster membership is unknown.
    const legacyRows = buildMonologueRosterSummary(sampleStatus());
    expect(legacyRows.map((r) => [r.key, r.state, r.adHoc ?? false])).toEqual([
      ["project-health", "active", false],
      ["chief-of-staff", "due", false],
      ["flaky-job", "backoff", false],
    ]);

    const rosterJobs = [
      {
        key: "chief-of-staff",
        priority: "P0" as const,
        cadence: "every_wake",
        intervalMinutes: null,
        role: "supervisor" as const,
        paused: false,
        prompt: "Check stalled threads.",
        rawLine: "- [P0 | every_wake | key:chief-of-staff] Check stalled threads.",
      },
      {
        key: "wiki-distill",
        priority: "P1" as const,
        cadence: "2h",
        intervalMinutes: 120,
        role: "supervisor" as const,
        paused: false,
        prompt: "Distill notes.",
        rawLine: "- [P1 | 2h | key:wiki-distill] Distill notes.",
      },
      {
        key: "project-health",
        priority: "P2" as const,
        cadence: "6h",
        intervalMinutes: 360,
        role: "supervisor" as const,
        paused: false,
        prompt: "Check delegated projects.",
        rawLine: "- [P2 | 6h | key:project-health] Check delegated projects.",
      },
      {
        key: "nightly-audit",
        priority: "P3" as const,
        cadence: "daily",
        intervalMinutes: 1440,
        role: "worker" as const,
        paused: true,
        prompt: "Run nightly audit.",
        rawLine: "- [P3 | daily | key:nightly-audit | paused] Run nightly audit.",
      },
    ];
    const deadOneOffs = [
      "portability-fix-v2",
      "portability-fix-v3",
      "wiki-to-core-codex-rereview-v5",
    ].map((jobKey, idx) => ({
      jobKey,
      lastDispatchedAt: "2026-12-30T10:00:00.000Z",
      lastCompletedAt: "2026-12-30T10:05:00.000Z",
      lastOutcome: idx === 0 ? "failed" : "ok",
      consecutiveFailures: idx === 0 ? 1 : 0,
      activeThreadId: null,
      backoffUntil: null,
      lastSummary: "Old retry.",
      updatedAt: "2026-12-30T10:05:00.000Z",
    }));

    const status = sampleStatus({
      rosterJobs,
      dueJobs: [rosterJobs[0]!],
      jobs: [...sampleStatus().jobs, ...deadOneOffs],
    });
    const rows = buildMonologueRosterSummary(status);
    expect(rows).toEqual([
      { key: "project-health", priority: "P2", cadence: "6h", state: "active" },
      { key: "chief-of-staff", priority: "P0", cadence: "every_wake", state: "due" },
      { key: "flaky-job", priority: "", cadence: "", state: "backoff", adHoc: true },
      { key: "wiki-distill", priority: "P1", cadence: "2h", state: "idle" },
      { key: "nightly-audit", priority: "P3", cadence: "daily", state: "paused" },
    ]);
    for (const dead of deadOneOffs) {
      expect(rows.some((r) => r.key === dead.jobKey)).toBe(false);
    }
  });
});

describe("FkdClient monologue & attention endpoints", () => {
  it("calls live /api/v1/monologue/*, /api/v1/attention/*, and PATCH /api/v1/settings", async () => {
    const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
    const statusFixture = sampleStatus();
    const pill = {
      id: "pill_01",
      kind: "question" as const,
      label: "Should CI run visual lint on drafts?",
      prompt: "Decide whether visual lint runs on draft PRs.",
      status: "surfaced" as const,
      createdAt: "2026-12-31T13:00:00.000Z",
      expiresAt: "2027-01-01T13:00:00.000Z",
      surfacedAt: "2026-12-31T13:50:00.000Z",
    };

    const transport: Transport = {
      async request(req) {
        const path = new URL(req.url).pathname;
        const body =
          typeof req.body === "string" && req.body
            ? (JSON.parse(req.body) as Record<string, unknown>)
            : undefined;
        calls.push({ method: req.method, path, ...(body ? { body } : {}) });

        if (path === "/api/v1/monologue/status") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify(statusFixture),
          };
        }
        if (path === "/api/v1/settings" && req.method === "PATCH") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ settings: body }),
          };
        }
        if (path === "/api/v1/monologue/run" && req.method === "POST") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ok: true, status: "started", runId: "mrun_1" }),
          };
        }
        if (path === "/api/v1/attention/presence" && req.method === "POST") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ok: true,
              attention: { appFocused: true, clientIdleMs: 1200 },
              presentAndIdle: true,
              pill,
            }),
          };
        }
        if (path === "/api/v1/attention/proactive" && req.method === "GET") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              pill,
              pills: [pill],
              ambientEligible: true,
              presentAndIdle: true,
              activeWindow: "day",
              status: {},
            }),
          };
        }
        if (path === "/api/v1/attention/proactive" && req.method === "POST") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ok: true, pill: { ...pill, status: "dismissed" } }),
          };
        }
        if (path === "/api/v1/client/activity" && req.method === "POST") {
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ok: true }),
          };
        }
        return {
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: "Unknown API route" }),
        };
      },
    };

    const client = new FkdClient({ baseUrl: "http://127.0.0.1:4790", transport });
    const status = await client.monologueStatus();
    expect(status.activeWindow).toBe("day");

    await client.updateMonologueConfig({
      enabled: true,
      dayIntervalMinutes: 15,
      maxConcurrentDispatches: 4,
    });
    const run = await client.runMonologue("Manual run");
    expect(run.ok).toBe(true);

    const presence = await client.postAttentionPresence({ appFocused: true, clientIdleMs: 1200 });
    expect(presence.pill?.id).toBe("pill_01");

    await client.postClientActivity({
      clientId: "pitchfork-desktop",
      state: "typing",
      surface: "composer",
    });

    const proactive = await client.getProactiveAttention();
    expect(proactive.pills).toHaveLength(1);

    const acted = await client.actProactiveAttention({ id: "pill_01", action: "not_relevant" });
    expect(acted.ok).toBe(true);

    expect(calls.some((c) => c.path.includes("/ext/learn"))).toBe(false);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/v1/monologue/status",
      "PATCH /api/v1/settings",
      "POST /api/v1/monologue/run",
      "POST /api/v1/attention/presence",
      "POST /api/v1/client/activity",
      "GET /api/v1/attention/proactive",
      "POST /api/v1/attention/proactive",
    ]);
    expect(calls[1]?.body).toEqual({
      extensions: {
        monologue: {
          enabled: true,
          dayIntervalMinutes: 15,
          maxConcurrentDispatches: 4,
        },
      },
    });
  });

  it("surfaces body.reason on HTTP 409 responses from runMonologue", async () => {
    const client = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      transport: {
        async request() {
          return {
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({
              ok: false,
              status: "skipped",
              reason: "monologue already running (thr_active_99)",
            }),
          };
        },
      },
    });
    await expect(client.runMonologue("Manual run")).rejects.toThrow(
      "monologue already running (thr_active_99)",
    );
  });

  it("ranks halted loops first in buildMonologueRosterSummary and exposes resume metadata", () => {
    const status = sampleStatus({
      rosterJobs: [
        {
          key: "chief-of-staff",
          priority: "P0",
          cadence: "every_wake",
          intervalMinutes: null,
          role: "supervisor",
          paused: false,
          prompt: "Check threads.",
          rawLine: "- [P0 | every_wake | key:chief-of-staff] Check threads.",
        },
        {
          key: "wiki-to-core",
          priority: "P1",
          cadence: "weekly",
          intervalMinutes: 10080,
          role: "supervisor",
          paused: false,
          prompt: "Back-port universal rules.",
          rawLine: "- [P1 | weekly | key:wiki-to-core] Back-port universal rules.",
        },
      ],
      haltedLoops: [
        {
          loopKey: "wiki-to-core",
          jobKey: "wiki-to-core",
          loopRounds: 2,
          haltedAt: "2026-12-31T14:00:00.000Z",
          haltReason: "Codex review FAIL/HOLD twice.",
          haltNotifiedAt: "2026-12-31T14:00:00.000Z",
          lastSummary: "Codex review FAIL/HOLD twice.",
        },
        {
          loopKey: "portability",
          jobKey: "portability-fix",
          loopRounds: 2,
          haltedAt: "2026-12-31T14:05:00.000Z",
          haltReason: "Two failed rounds.",
          haltNotifiedAt: "2026-12-31T14:05:00.000Z",
          lastSummary: "Two failed rounds.",
        },
      ],
    });
    const rows = buildMonologueRosterSummary(status);
    expect(
      rows.slice(0, 2).map((r) => ({ key: r.key, state: r.state, loopKey: r.loopKey })),
    ).toEqual([
      { key: "wiki-to-core", state: "halted", loopKey: "wiki-to-core" },
      { key: "portability", state: "halted", loopKey: "portability" },
    ]);
    expect(rows[0]?.haltReason).toBe("Codex review FAIL/HOLD twice.");
    expect(rows[0]?.loopRounds).toBe(2);
    expect(rows[1]?.adHoc).toBe(true);
  });

  it("calls POST /api/v1/monologue/loops/:loopKey/resume via resumeMonologueLoop", async () => {
    const calls: { method: string; path: string }[] = [];
    const client = new FkdClient({
      baseUrl: "http://127.0.0.1:4790",
      transport: {
        async request(req) {
          calls.push({ method: req.method, path: new URL(req.url).pathname });
          return {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              ok: true,
              loopKey: "wiki-to-core",
              clearedKeys: ["wiki-to-core"],
            }),
          };
        },
      },
    });
    const res = await client.resumeMonologueLoop("wiki-to-core");
    expect(res.ok).toBe(true);
    expect(res.loopKey).toBe("wiki-to-core");
    expect(calls).toEqual([
      { method: "POST", path: "/api/v1/monologue/loops/wiki-to-core/resume" },
    ]);
  });
});

describe("Unified Push Notifications settings helpers", () => {
  it("extracts defaults and settings.extensions['push-notifications']", () => {
    expect(extractPushNotificationsConfig(undefined)).toEqual({
      minSeverity: "info",
      quietStart: "",
      quietEnd: "",
      cooldownSec: "30",
      bell: true,
      webhookUrl: "",
      command: "",
    });
    expect(
      extractPushNotificationsConfig({
        extensions: {
          "push-notifications": {
            minSeverity: "urgent",
            quietStart: "22:30",
            quietEnd: "07:00",
            cooldownSec: 120,
            bell: false,
            webhookUrl: "https://hooks.example/alert",
            command: "notify-send",
          },
        },
      }),
    ).toEqual({
      minSeverity: "urgent",
      quietStart: "22:30",
      quietEnd: "07:00",
      cooldownSec: "120",
      bell: false,
      webhookUrl: "https://hooks.example/alert",
      command: "notify-send",
    });
  });

  it("validates quiet hours, cooldown, and webhook URL and builds patch", () => {
    const valid = extractPushNotificationsConfig(undefined);
    expect(validatePushNotificationsForm(valid)).toBeNull();
    expect(validatePushNotificationsForm({ ...valid, quietStart: "22:00" })).toMatch(/both quiet/);
    expect(
      validatePushNotificationsForm({ ...valid, quietStart: "25:00", quietEnd: "08:00" }),
    ).toMatch(/HH:MM/);
    expect(validatePushNotificationsForm({ ...valid, cooldownSec: "-1" })).toMatch(/whole number/);
    expect(validatePushNotificationsForm({ ...valid, webhookUrl: "ftp://bad" })).toMatch(
      /http:\/\/ or https:\/\//,
    );
    expect(
      buildPushNotificationsPatch({
        minSeverity: "warn",
        quietStart: " 22:00 ",
        quietEnd: " 08:00 ",
        cooldownSec: "45",
        bell: false,
        webhookUrl: " https://hooks.example/x ",
        command: " echo ok ",
      }),
    ).toEqual({
      minSeverity: "warn",
      quietStart: "22:00",
      quietEnd: "08:00",
      cooldownSec: 45,
      bell: false,
      webhookUrl: "https://hooks.example/x",
      command: "echo ok",
    });
  });
});
