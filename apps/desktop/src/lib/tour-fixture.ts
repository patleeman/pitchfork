// Minimal, jargon-free 3-beat Northstar walkthrough fixture for `?embed=1&tour=1`.
// Designed for pitchfork.work so first-time visitors watch 3 simulated agents
// work simultaneously, extract a Wiki rule, and run Background Monologue.

import type { TourScenario } from "./embed";
import { wantsTourMode } from "./embed";
import type {
  ApprovalRecord,
  AttentionItem,
  DesignDetail,
  LedgerEntry,
  LedgerTag,
  PageDetail,
  ThreadEvent,
  ThreadRecord,
  Topic,
  WikiProposalRecord,
  WikiUsageStats,
} from "./types";

export const TOUR_WIKI_CHECKOUT_PATH = "/projects/northstar/checkout-rules.md";
export const TOUR_WIKI_ONBOARDING_PATH = "/projects/northstar/onboarding.md";
export const TOUR_ATTENTION_DECISION_ID = "att_tour_ship_webhook";

export const TOUR_WORKER_IDS = {
  promo: "thr_tour_promo",
  copy: "thr_tour_copy",
  webhook: "thr_tour_webhook",
} as const;

export const TOUR_BEAT1_PROMPTS = {
  p1: "Fix the checkout promo code bug on annual plans.",
  p2: "Draft the new Team tier pricing copy.",
  p3: "Audit the Stripe webhook retry tests.",
  p4: "Quick check—did we cap trial extensions at 14 days?",
} as const;

export const TOUR_BEAT2_PROMPT = "Save those billing rules so future workers never break them.";

export interface TourDataset {
  readonly latestSeq: number;
  readonly wikiCommit: string;
  readonly threads: Record<string, ThreadRecord>;
  readonly threadEvents: Record<string, ThreadEvent[]>;
  readonly ledger: LedgerEntry[];
  readonly ledgerTags: Record<number, LedgerTag>;
  readonly approvals: ApprovalRecord[];
  readonly attention: AttentionItem[];
  readonly proposals: WikiProposalRecord[];
  readonly topics: Topic[];
  readonly pages: Record<string, PageDetail>;
  readonly designs: Record<string, DesignDetail>;
  readonly wikiNodes: Record<string, { title: string; summary: string; raw: string }>;
  readonly wikiUsage: Record<string, WikiUsageStats>;
  readonly monologueLastRun: Record<string, unknown>;
}

export const TOUR_PROVIDER = "antigravity";
export const TOUR_MODEL = "gemini-3-neon-high";
export const TOUR_HOST = "local";
export const TOUR_CWD = "/workspace/northstar";
export const TOUR_WIKI_COMMIT = "c8d4109f2a1b";

export function localOvernightIso(hour: number, minute: number): string {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() > Date.now()) d.setDate(d.getDate() - 1);
  return d.toISOString();
}

export function isTourFixtureRequested(): boolean {
  return wantsTourMode();
}

export function buildTourWikiNodes(): Record<
  string,
  { title: string; summary: string; raw: string }
> {
  return {
    "/root.md": {
      title: "Operating Root",
      summary: "Shared principles across every project.",
      raw: `---
title: Operating Root
summary: Shared principles across every project.
---
# Operating Root

## How We Work
- Keep answers direct, calm, and easy to skim.
- Fork focused workers for multi-step work so Main stays ready for new questions.
- Capture durable rules in the Wiki right after shipping fixes.
`,
    },
    "/domains/writing-style.md": {
      title: "Writing Style",
      summary: "Clear, plain English on the first read.",
      raw: `---
title: Writing Style
summary: Clear, plain English on the first read.
---
# Writing Style

## Rules
- Lead with the decision or result before supporting details.
- Prefer short sentences, everyday words, and active verbs.
- Skip filler and keep customer-facing copy concrete.
`,
    },
    [TOUR_WIKI_CHECKOUT_PATH]: {
      title: "Checkout Pricing Doctrine",
      summary: "Updated from today's annual promo and trial billing session.",
      raw: `---
title: Checkout Pricing Doctrine
summary: Updated from today's annual promo and trial billing session.
---
# Checkout Pricing Doctrine

## Discounts & Taxes
- Always prorate annual promo discounts before tax.
- Show total annual savings clearly beside monthly Team tier pricing.

## Trial Policy
- Keep trial extensions capped at 14 days across every plan.

## Before Merging
- Run the checkout totals test before merging any pricing change.
`,
    },
    "/projects/northstar/billing.md": {
      title: "Billing Rules",
      summary: "Plan tiers, invoices, and payment retries.",
      raw: `---
title: Billing Rules
summary: Plan tiers, invoices, and payment retries.
---
# Billing Rules

## Plans
- Starter: $19/month billed annually
- Team: $49/seat/month billed annually

## Trials
- Standard trials run 14 days. Extensions stay capped at 14 days max.
`,
    },
    [TOUR_WIKI_ONBOARDING_PATH]: {
      title: "Onboarding",
      summary: "Welcome flow and trial setup notes updated overnight.",
      raw: `---
title: Onboarding
summary: Welcome flow and trial setup notes updated overnight.
---
# Onboarding

## Trial Checklist
- Send the welcome email right after workspace creation.
- Remind admins on day 10 that trial extensions are capped at 14 days.
- Offer a quick billing preview before the first invoice posts.
`,
    },
  };
}

export function buildTourPages(
  nowIso: (offsetMinutes?: number) => string,
): Record<string, PageDetail> {
  return {
    pg_northstar_pricing: {
      id: "pg_northstar_pricing",
      relPath: "plans/team-tier-pricing.md",
      title: "Team Tier Pricing Copy",
      kind: "note",
      status: "active",
      pinned: true,
      rev: "rev_ns02",
      createdAt: nowIso(-20),
      updatedAt: nowIso(-1),
      bodyPreview: "Clear headline, annual savings line, and simple seat pricing for Team plans.",
      openCommentCount: 0,
      threadId: TOUR_WORKER_IDS.copy,
      body: `# Team Tier Pricing Copy

## Headline
Simple pricing for growing teams.

## Subhead
Collaborate in one shared workspace—save 20% when you bill annually.

- Unlimited projects and shared billing
- 14-day free trial (extensions capped at 14 days)`,
      comments: [],
    },
  };
}

export function buildTourTopics(
  nowIso: (offsetMinutes?: number) => string,
  beat: TourScenario,
  activeCountOverride?: number,
): Topic[] {
  const isMonologue = beat === "tour-monologue";
  const activeCount = activeCountOverride ?? (beat === "tour-fork" ? 3 : 0);
  const forkAction =
    activeCount > 0
      ? `${activeCount} ${activeCount === 1 ? "agent" : "agents"} working`
      : "3 updates merged";
  return [
    {
      id: "top_northstar",
      title: "Northstar Store",
      status: "active",
      priority: 3,
      ownershipMode: "pairing",
      delegationState: isMonologue
        ? "waiting_on_you"
        : beat === "tour-wiki"
          ? "healthy"
          : activeCount > 0
            ? "moving"
            : "healthy",
      summary: isMonologue
        ? "Overnight check-in finished. One release choice waiting."
        : beat === "tour-wiki"
          ? "Checkout rules saved to the Wiki."
          : activeCount > 0
            ? "Promo fix, pricing copy, and webhook audit running together."
            : "All 3 updates merged cleanly.",
      nextAction: isMonologue
        ? "Waiting on you"
        : beat === "tour-wiki"
          ? "Wiki updated"
          : forkAction,
      ledgerSeq: null,
      threadIds: isMonologue
        ? [TOUR_WORKER_IDS.webhook]
        : [TOUR_WORKER_IDS.promo, TOUR_WORKER_IDS.copy, TOUR_WORKER_IDS.webhook],
      pageIds: ["pg_northstar_pricing"],
      updatedAt: nowIso(-1),
    },
    {
      id: "top_pricing_launch",
      title: "Team Pricing Launch",
      status: "active",
      priority: 2,
      ownershipMode: "pairing",
      delegationState: "healthy",
      summary: "Pricing copy drafted and ready for launch review.",
      nextAction: "Ready to review",
      ledgerSeq: null,
      threadIds: [],
      pageIds: ["pg_northstar_pricing"],
      updatedAt: nowIso(-14),
    },
    {
      id: "top_onboarding",
      title: "Onboarding Check",
      status: "active",
      priority: 1,
      ownershipMode: "delegated",
      delegationState: "healthy",
      standingBar: "Keep onboarding notes aligned with billing rules.",
      checkIntervalMinutes: 720,
      summary: "Nightly check keeps docs and billing rules in sync.",
      nextAction: "Healthy · next check in 12h",
      ledgerSeq: null,
      threadIds: [],
      pageIds: [],
      updatedAt: nowIso(-28),
    },
  ];
}

export function makeTourWorkerThreads(
  nowIso: (offsetMinutes?: number) => string,
): Record<string, ThreadRecord> {
  return {
    [TOUR_WORKER_IDS.promo]: {
      id: TOUR_WORKER_IDS.promo,
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:3",
      title: "Annual promo fix",
      goal: "Fix promo code proration on annual checkout plans and run tests.",
      role: "worker",
      status: "active",
      interactive: false,
      cwd: TOUR_CWD,
      host: TOUR_HOST,
      wikiCommit: TOUR_WIKI_COMMIT,
      wikiPaths: [TOUR_WIKI_CHECKOUT_PATH],
      createdAt: nowIso(-2),
      updatedAt: nowIso(-0.2),
    },
    [TOUR_WORKER_IDS.copy]: {
      id: TOUR_WORKER_IDS.copy,
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:6",
      title: "Team tier pricing copy",
      goal: "Draft clear pricing page copy for the new Team tier.",
      role: "worker",
      status: "active",
      interactive: false,
      cwd: TOUR_CWD,
      host: TOUR_HOST,
      wikiCommit: TOUR_WIKI_COMMIT,
      wikiPaths: ["/domains/writing-style.md"],
      createdAt: nowIso(-1.7),
      updatedAt: nowIso(-0.15),
    },
    [TOUR_WORKER_IDS.webhook]: {
      id: TOUR_WORKER_IDS.webhook,
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:9",
      title: "Stripe webhook retry audit",
      goal: "Audit the Stripe webhook retry tests and eliminate timing flakes.",
      role: "worker",
      status: "active",
      interactive: false,
      cwd: TOUR_CWD,
      host: TOUR_HOST,
      wikiCommit: TOUR_WIKI_COMMIT,
      wikiPaths: ["/projects/northstar/billing.md"],
      createdAt: nowIso(-1.4),
      updatedAt: nowIso(-0.1),
    },
  };
}

/**
 * Peak snapshot for Beat 1 (shown before clicking Play and under reduced motion):
 * all 3 simulated agents are visibly active simultaneously alongside the 4 prompts
 * and Main's instant unblocked answer.
 */
function buildForkBeat(nowIso: (offsetMinutes?: number) => string) {
  const threads = makeTourWorkerThreads(nowIso);

  const threadEvents: Record<string, ThreadEvent[]> = {
    [TOUR_WORKER_IDS.promo]: [
      {
        seq: 1,
        ts: nowIso(-2),
        kind: "message",
        actor: "human",
        text: TOUR_BEAT1_PROMPTS.p1,
      },
      {
        seq: 2,
        ts: nowIso(-1.8),
        kind: "tool_call",
        callId: "tc_promo_read",
        tool: "read_file",
        input: { path: "src/checkout/totals.ts" },
      },
      {
        seq: 3,
        ts: nowIso(-1.4),
        kind: "tool_result",
        callId: "tc_promo_read",
        tool: "read_file",
        ok: true,
        summary: "Discount applied after tax on annual plans",
        output: "applyPromoDiscount() runs after tax calculation instead of before.",
      },
      {
        seq: 4,
        ts: nowIso(-0.5),
        kind: "tool_call",
        callId: "tc_promo_edit",
        tool: "edit_file",
        input: { path: "src/checkout/totals.ts" },
      },
    ],
    [TOUR_WORKER_IDS.copy]: [
      {
        seq: 1,
        ts: nowIso(-1.7),
        kind: "message",
        actor: "human",
        text: TOUR_BEAT1_PROMPTS.p2,
      },
      {
        seq: 2,
        ts: nowIso(-1.3),
        kind: "tool_call",
        callId: "tc_copy_read",
        tool: "read_file",
        input: { path: "plans/team-tier-pricing.md" },
      },
      {
        seq: 3,
        ts: nowIso(-0.7),
        kind: "tool_result",
        callId: "tc_copy_read",
        tool: "read_file",
        ok: true,
        summary: "Loaded Team plan limits and annual discount",
        output: "Team: $49/seat/month billed annually, 20% annual savings.",
      },
      {
        seq: 4,
        ts: nowIso(-0.2),
        kind: "tool_call",
        callId: "tc_copy_edit",
        tool: "edit_file",
        input: { path: "plans/team-tier-pricing.md" },
      },
    ],
    [TOUR_WORKER_IDS.webhook]: [
      {
        seq: 1,
        ts: nowIso(-1.4),
        kind: "message",
        actor: "human",
        text: TOUR_BEAT1_PROMPTS.p3,
      },
      {
        seq: 2,
        ts: nowIso(-0.9),
        kind: "tool_call",
        callId: "tc_wh_test",
        tool: "run_tests",
        input: { command: "stripe webhook retry suite" },
      },
    ],
  };

  const ledger: LedgerEntry[] = [
    {
      seq: 1,
      id: "ent_1",
      actor: "human",
      createdAt: nowIso(-2),
      refs: [],
      kind: "message",
      role: "human",
      text: TOUR_BEAT1_PROMPTS.p1,
    },
    {
      seq: 2,
      id: "ent_2",
      actor: "main",
      createdAt: nowIso(-1.98),
      refs: [{ target: "ent_1", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      text: "Started **Annual promo fix** in the background—chat is still open if you need anything else.",
    },
    {
      seq: 3,
      id: "ent_3",
      actor: "main",
      createdAt: nowIso(-1.96),
      refs: [],
      kind: "thread_fork",
      threadId: TOUR_WORKER_IDS.promo,
      title: "Annual promo fix",
      goal: threads[TOUR_WORKER_IDS.promo]!.goal,
      role: "worker",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      host: TOUR_HOST,
      cwd: TOUR_CWD,
    },
    {
      seq: 4,
      id: "ent_4",
      actor: "human",
      createdAt: nowIso(-1.72),
      refs: [],
      kind: "message",
      role: "human",
      text: TOUR_BEAT1_PROMPTS.p2,
    },
    {
      seq: 5,
      id: "ent_5",
      actor: "main",
      createdAt: nowIso(-1.7),
      refs: [{ target: "ent_4", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      text: "Kicked off **Team tier pricing copy** in the background too.",
    },
    {
      seq: 6,
      id: "ent_6",
      actor: "main",
      createdAt: nowIso(-1.68),
      refs: [],
      kind: "thread_fork",
      threadId: TOUR_WORKER_IDS.copy,
      title: "Team tier pricing copy",
      goal: threads[TOUR_WORKER_IDS.copy]!.goal,
      role: "worker",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      host: TOUR_HOST,
      cwd: TOUR_CWD,
    },
    {
      seq: 7,
      id: "ent_7",
      actor: "human",
      createdAt: nowIso(-1.42),
      refs: [],
      kind: "message",
      role: "human",
      text: TOUR_BEAT1_PROMPTS.p3,
    },
    {
      seq: 8,
      id: "ent_8",
      actor: "main",
      createdAt: nowIso(-1.4),
      refs: [{ target: "ent_7", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      text: "Started **Stripe webhook retry audit** as well—all three are running in the sidebar now.",
    },
    {
      seq: 9,
      id: "ent_9",
      actor: "main",
      createdAt: nowIso(-1.38),
      refs: [],
      kind: "thread_fork",
      threadId: TOUR_WORKER_IDS.webhook,
      title: "Stripe webhook retry audit",
      goal: threads[TOUR_WORKER_IDS.webhook]!.goal,
      role: "worker",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      host: TOUR_HOST,
      cwd: TOUR_CWD,
    },
    {
      seq: 10,
      id: "ent_10",
      actor: "human",
      createdAt: nowIso(-0.8),
      refs: [],
      kind: "message",
      role: "human",
      text: TOUR_BEAT1_PROMPTS.p4,
    },
    {
      seq: 11,
      id: "ent_11",
      actor: "main",
      createdAt: nowIso(-0.78),
      refs: [{ target: "ent_10", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      text: "Yes—14 days max, set in your Billing rules.",
    },
  ];

  return { threads, threadEvents, ledger, attention: [] as AttentionItem[] };
}

function buildWikiBeat(nowIso: (offsetMinutes?: number) => string) {
  const threads: Record<string, ThreadRecord> = {
    [TOUR_WORKER_IDS.promo]: {
      id: TOUR_WORKER_IDS.promo,
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:3",
      title: "Annual promo fix · 14 tests pass",
      goal: "Fix promo code proration on annual checkout plans and run tests.",
      role: "worker",
      status: "landed",
      interactive: false,
      cwd: TOUR_CWD,
      host: TOUR_HOST,
      wikiCommit: TOUR_WIKI_COMMIT,
      wikiPaths: [TOUR_WIKI_CHECKOUT_PATH],
      landSummary: "Fixed annual promo proration before tax. All 14 checkout tests pass.",
      createdAt: nowIso(-4),
      updatedAt: nowIso(-2),
      sealedAt: nowIso(-2),
    },
  };

  const threadEvents: Record<string, ThreadEvent[]> = {};

  const ledger: LedgerEntry[] = [
    {
      seq: 1,
      id: "ent_201",
      actor: "human",
      createdAt: nowIso(-4),
      refs: [],
      kind: "message",
      role: "human",
      text: TOUR_BEAT1_PROMPTS.p1,
    },
    {
      seq: 2,
      id: "ent_202",
      actor: "main",
      createdAt: nowIso(-2),
      refs: [{ target: "ent_201", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      text: "Fixed annual promo proration before tax. All 14 checkout tests pass.",
    },
    {
      seq: 3,
      id: "ent_203",
      actor: "human",
      createdAt: nowIso(-1.3),
      refs: [],
      kind: "message",
      role: "human",
      text: "Save those billing rules so this never comes back.",
    },
    {
      seq: 4,
      id: "ent_204",
      actor: "main",
      createdAt: nowIso(-1),
      refs: [{ target: "ent_203", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      text: "Saved those billing rules to **Checkout Pricing Doctrine** so future agents follow them automatically.",
    },
    {
      seq: 5,
      id: "ent_205",
      actor: "main",
      createdAt: nowIso(-0.8),
      refs: [],
      kind: "wiki_commit",
      gitCommit: TOUR_WIKI_COMMIT,
      paths: [TOUR_WIKI_CHECKOUT_PATH],
    },
  ];

  return { threads, threadEvents, ledger, attention: [] as AttentionItem[] };
}

export function buildTourMonologueAttention(
  nowIso: (offsetMinutes?: number) => string,
): AttentionItem {
  return {
    id: TOUR_ATTENTION_DECISION_ID,
    kind: "decision",
    source: "ask_human",
    threadKey: "main",
    threadId: null,
    segmentId: null,
    topicId: "top_northstar",
    anchorEntryId: "ent_305",
    anchorEntrySeq: 5,
    title: "Ship the webhook test fix to production now, or hold for Monday's release?",
    body: "The fix only updates the Stripe webhook retry test and passes 10/10 runs.",
    options: [
      { id: "ship", label: "Ship now" },
      { id: "hold", label: "Hold for Monday" },
    ],
    action: null,
    secretMeta: null,
    blocking: true,
    urgent: false,
    dedupeKey: null,
    cooldownUntil: null,
    occurrenceCount: 1,
    status: "open",
    resolution: null,
    legacyRef: null,
    createdAt: nowIso(-15),
    updatedAt: nowIso(-15),
    resolvedAt: null,
  };
}

function buildMonologueBeat(nowIso: (offsetMinutes?: number) => string) {
  const threads: Record<string, ThreadRecord> = {
    [TOUR_WORKER_IDS.webhook]: {
      id: TOUR_WORKER_IDS.webhook,
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:2",
      title: "Stripe webhook test fix",
      goal: "Repair the flaky Stripe webhook retry test after the overnight dependency bump.",
      role: "worker",
      status: "landed",
      interactive: false,
      cwd: TOUR_CWD,
      host: TOUR_HOST,
      wikiCommit: TOUR_WIKI_COMMIT,
      wikiPaths: ["/projects/northstar/billing.md"],
      landSummary: "Updated mock timestamp clock in webhook retry test. Suite passes 10/10 runs.",
      createdAt: localOvernightIso(3, 12),
      updatedAt: localOvernightIso(3, 21),
      sealedAt: localOvernightIso(3, 21),
    },
  };

  const threadEvents: Record<string, ThreadEvent[]> = {
    [TOUR_WORKER_IDS.webhook]: [
      {
        seq: 1,
        ts: nowIso(-420),
        kind: "message",
        actor: "human",
        text: "Investigate and fix the flaky Stripe webhook retry test.",
      },
      {
        seq: 2,
        ts: nowIso(-418),
        kind: "tool_call",
        callId: "tc_wh_test",
        tool: "run_tests",
        input: { command: "stripe webhook retry test" },
      },
      {
        seq: 3,
        ts: nowIso(-413),
        kind: "tool_result",
        callId: "tc_wh_test",
        tool: "run_tests",
        ok: true,
        summary: "Passed 10 consecutive runs",
        output: "Clock fixture frozen consistently across retries.",
      },
      {
        seq: 4,
        ts: nowIso(-412),
        kind: "message",
        actor: "assistant",
        text: "Updated mock timestamp clock in webhook retry test. Suite passes 10/10 runs.",
      },
    ],
  };

  const attention: AttentionItem[] = [buildTourMonologueAttention(nowIso)];

  const ledger: LedgerEntry[] = [
    {
      seq: 1,
      id: "ent_301",
      actor: "monologue",
      createdAt: localOvernightIso(3, 12),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "quiet",
      quiet: true,
      text: "Overnight check-in · Checked open projects at 3:12 AM",
    },
    {
      seq: 2,
      id: "ent_302",
      actor: "main",
      createdAt: localOvernightIso(3, 13),
      refs: [],
      kind: "thread_fork",
      threadId: TOUR_WORKER_IDS.webhook,
      title: "Stripe webhook test fix",
      goal: "Repair the flaky Stripe webhook retry test after the overnight dependency bump.",
      role: "worker",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      host: TOUR_HOST,
      cwd: TOUR_CWD,
    },
    {
      seq: 3,
      id: "ent_303",
      actor: "main",
      createdAt: localOvernightIso(3, 21),
      refs: [],
      kind: "thread_land",
      threadId: TOUR_WORKER_IDS.webhook,
      summary: "Updated mock timestamp clock in webhook retry test. Suite passes 10/10 runs.",
      landedBy: "main",
    },
    {
      seq: 4,
      id: "ent_304",
      actor: "main",
      createdAt: localOvernightIso(3, 23),
      refs: [],
      kind: "wiki_commit",
      gitCommit: TOUR_WIKI_COMMIT,
      paths: [TOUR_WIKI_ONBOARDING_PATH],
    },
    {
      seq: 5,
      id: "ent_305",
      actor: "main",
      createdAt: nowIso(-15),
      refs: [],
      kind: "message",
      role: "assistant",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      text: "**Overnight check-in**\n\nWhile you were away, I checked your open projects and handled two things:\n\n- **Fixed a stale Stripe webhook test** that started failing after a dependency bump.\n- **Updated two onboarding notes** in the Wiki to match the 14-day trial cap.\n\nEverything else is healthy. Pick an option below for when to ship the test fix.",
    },
  ];

  return { threads, threadEvents, ledger, attention };
}

export function buildTourDataset(
  nowIso: (offsetMinutes?: number) => string,
  beat: TourScenario = "tour-fork",
): TourDataset {
  const part =
    beat === "tour-wiki"
      ? buildWikiBeat(nowIso)
      : beat === "tour-monologue"
        ? buildMonologueBeat(nowIso)
        : buildForkBeat(nowIso);

  const ledgerTags: Record<number, LedgerTag> = {};
  const latestSeq = part.ledger.reduce((max, entry) => Math.max(max, entry.seq), 0);

  return {
    latestSeq,
    wikiCommit: TOUR_WIKI_COMMIT,
    threads: part.threads,
    threadEvents: part.threadEvents,
    ledger: part.ledger,
    ledgerTags,
    approvals: [],
    attention: part.attention,
    proposals: [],
    topics: buildTourTopics(nowIso, beat),
    pages: buildTourPages(nowIso),
    designs: {},
    wikiNodes: buildTourWikiNodes(),
    wikiUsage: {},
    monologueLastRun: {
      id: "mrun_tour_01",
      trigger: "schedule",
      threadId: TOUR_WORKER_IDS.webhook,
      status: "completed",
      fromSeq: 301,
      toSeq: 305,
      summary: "Fixed a stale Stripe webhook test and updated two onboarding notes.",
      createdAt: localOvernightIso(3, 12),
      completedAt: localOvernightIso(3, 23),
    },
  };
}
