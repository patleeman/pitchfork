// Minimal, jargon-free 3-beat Northstar walkthrough fixture for `?embed=1&tour=1`.
// Designed for pitchfork.work so first-time visitors grasp parallel worker forks,
// the self-improving structured Wiki, and proactive Background Monologue in 2 seconds.

import type { TourScenario } from "./embed";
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
export const TOUR_ATTENTION_DECISION_ID = "att_tour_ship_webhook";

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

const TOUR_PROVIDER = "antigravity";
const TOUR_MODEL = "gemini-3-neon-high";
const TOUR_HOST = "local";
const TOUR_CWD = "/workspace/northstar";
const TOUR_WIKI_COMMIT = "c8d4109f2a1b";

function localOvernightIso(hour: number, minute: number): string {
  const d = new Date();
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() > Date.now()) d.setDate(d.getDate() - 1);
  return d.toISOString();
}

export function isTourFixtureRequested(): boolean {
  try {
    const params = new URLSearchParams(window.location.search);
    return params.get("embed") === "1" && params.get("tour") === "1";
  } catch {
    return false;
  }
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
    "/projects/northstar/onboarding.md": {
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

function buildTourPages(nowIso: (offsetMinutes?: number) => string): Record<string, PageDetail> {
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
      threadId: "thr_tour_copy",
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

function buildTourTopics(nowIso: (offsetMinutes?: number) => string, beat: TourScenario): Topic[] {
  const isMonologue = beat === "tour-monologue";
  return [
    {
      id: "top_northstar",
      title: "Northstar Store",
      status: "active",
      priority: 3,
      ownershipMode: "pairing",
      delegationState: isMonologue ? "waiting_on_you" : beat === "tour-wiki" ? "healthy" : "moving",
      summary: isMonologue
        ? "Overnight upkeep finished. One release choice waiting."
        : beat === "tour-wiki"
          ? "Checkout doctrine updated in Wiki."
          : "Annual promo fix and Team pricing copy.",
      nextAction: isMonologue
        ? "Waiting on you"
        : beat === "tour-wiki"
          ? "Wiki updated"
          : "2 updates merged",
      ledgerSeq: null,
      threadIds: isMonologue ? ["thr_tour_webhook"] : ["thr_tour_promo", "thr_tour_copy"],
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

function buildForkBeat(nowIso: (offsetMinutes?: number) => string) {
  const threads: Record<string, ThreadRecord> = {
    thr_tour_promo: {
      id: "thr_tour_promo",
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
      createdAt: nowIso(-3),
      updatedAt: nowIso(-1.2),
      sealedAt: nowIso(-1.2),
    },
    thr_tour_copy: {
      id: "thr_tour_copy",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:6",
      title: "Team tier pricing copy · ready for review",
      goal: "Draft clear pricing page copy for the new Team tier.",
      role: "worker",
      status: "landed",
      interactive: false,
      cwd: TOUR_CWD,
      host: TOUR_HOST,
      wikiCommit: TOUR_WIKI_COMMIT,
      wikiPaths: ["/domains/writing-style.md"],
      landSummary: "Drafted Team tier headline, annual savings line, and FAQ summary.",
      createdAt: nowIso(-2.7),
      updatedAt: nowIso(-0.8),
      sealedAt: nowIso(-0.8),
    },
  };

  const threadEvents: Record<string, ThreadEvent[]> = {
    thr_tour_promo: [
      {
        seq: 1,
        ts: nowIso(-3),
        kind: "message",
        actor: "human",
        text: "Fix the checkout promo code bug on annual plans.",
      },
      {
        seq: 2,
        ts: nowIso(-2.8),
        kind: "tool_call",
        callId: "tc_promo_read",
        tool: "read_file",
        input: { path: "src/checkout/totals.ts" },
      },
      {
        seq: 3,
        ts: nowIso(-2.6),
        kind: "tool_result",
        callId: "tc_promo_read",
        tool: "read_file",
        ok: true,
        summary: "Found discount applied after tax on annual plans",
        output: "applyPromoDiscount() ran after tax calculation instead of before.",
      },
      {
        seq: 4,
        ts: nowIso(-1.6),
        kind: "tool_call",
        callId: "tc_promo_test",
        tool: "run_tests",
        input: { command: "checkout totals tests" },
      },
      {
        seq: 5,
        ts: nowIso(-1.3),
        kind: "tool_result",
        callId: "tc_promo_test",
        tool: "run_tests",
        ok: true,
        summary: "14 checkout tests passed",
        output: "All annual and monthly promo code cases passed.",
      },
      {
        seq: 6,
        ts: nowIso(-1.2),
        kind: "message",
        actor: "assistant",
        text: "Fixed annual promo proration before tax. All 14 checkout tests pass.",
      },
    ],
    thr_tour_copy: [
      {
        seq: 1,
        ts: nowIso(-2.7),
        kind: "message",
        actor: "human",
        text: "Draft the new Team tier pricing copy.",
      },
      {
        seq: 2,
        ts: nowIso(-1.1),
        kind: "message",
        actor: "assistant",
        text: "Drafted Team tier headline, annual savings line, and FAQ summary in plain English.",
      },
    ],
  };

  const ledger: LedgerEntry[] = [
    {
      seq: 1,
      id: "ent_1",
      actor: "human",
      createdAt: nowIso(-3),
      refs: [],
      kind: "message",
      role: "human",
      text: "Fix the checkout promo code bug on annual plans.",
    },
    {
      seq: 2,
      id: "ent_2",
      actor: "main",
      createdAt: nowIso(-2.98),
      refs: [{ target: "ent_1", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      text: "Forked a worker to fix annual promo codes—still right here if you need anything else.",
    },
    {
      seq: 3,
      id: "ent_3",
      actor: "main",
      createdAt: nowIso(-2.96),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_tour_promo",
      title: "Annual promo fix · 14 tests pass",
      goal: "Fix promo code proration on annual checkout plans and run tests.",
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
      createdAt: nowIso(-2.75),
      refs: [],
      kind: "message",
      role: "human",
      text: "Also draft the new Team tier pricing copy.",
    },
    {
      seq: 5,
      id: "ent_5",
      actor: "main",
      createdAt: nowIso(-2.72),
      refs: [{ target: "ent_4", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      text: "Forked a second worker for the Team tier copy while the checkout fix runs.",
    },
    {
      seq: 6,
      id: "ent_6",
      actor: "main",
      createdAt: nowIso(-2.7),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_tour_copy",
      title: "Team tier pricing copy · ready for review",
      goal: "Draft clear pricing page copy for the new Team tier.",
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
      createdAt: nowIso(-2.58),
      refs: [],
      kind: "message",
      role: "human",
      text: "Quick check—did we cap trial extensions at 14 days?",
    },
    {
      seq: 8,
      id: "ent_8",
      actor: "main",
      createdAt: nowIso(-2.55),
      refs: [{ target: "ent_7", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      text: "Yes—14 days max, set in your Billing rules.",
    },
    {
      seq: 9,
      id: "ent_9",
      actor: "main",
      createdAt: nowIso(-1.2),
      refs: [],
      kind: "thread_land",
      threadId: "thr_tour_promo",
      summary: "Fixed annual promo proration before tax. All 14 checkout tests pass.",
      landedBy: "main",
    },
    {
      seq: 10,
      id: "ent_10",
      actor: "main",
      createdAt: nowIso(-0.8),
      refs: [],
      kind: "thread_land",
      threadId: "thr_tour_copy",
      summary: "Drafted Team tier headline, annual savings line, and FAQ summary.",
      landedBy: "main",
    },
    {
      seq: 11,
      id: "ent_11",
      actor: "main",
      createdAt: nowIso(-0.7),
      refs: [],
      kind: "message",
      role: "assistant",
      provider: TOUR_PROVIDER,
      model: TOUR_MODEL,
      text: "Both workers merged: promo codes prorate before tax (14 tests pass) and Team pricing copy is ready.",
    },
  ];

  return { threads, threadEvents, ledger, attention: [] as AttentionItem[] };
}

function buildWikiBeat(nowIso: (offsetMinutes?: number) => string) {
  const threads: Record<string, ThreadRecord> = {
    thr_tour_promo: {
      id: "thr_tour_promo",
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
      text: "Fix the checkout promo code bug on annual plans.",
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
      text: "I'll update the wiki with the new doctrine after working on this project.",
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

function buildMonologueBeat(nowIso: (offsetMinutes?: number) => string) {
  const threads: Record<string, ThreadRecord> = {
    thr_tour_webhook: {
      id: "thr_tour_webhook",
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
    thr_tour_webhook: [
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

  const attention: AttentionItem[] = [
    {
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
    },
  ];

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
      text: "Background Monologue — Checked open projects overnight",
    },
    {
      seq: 2,
      id: "ent_302",
      actor: "main",
      createdAt: localOvernightIso(3, 13),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_tour_webhook",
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
      threadId: "thr_tour_webhook",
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
      paths: ["/projects/northstar/onboarding.md"],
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
      text: "**Background Monologue · Overnight upkeep**\n\nWhile you were away, I checked your open projects and handled two items:\n\n- **Fixed a stale Stripe webhook test** that started failing after a dependency bump.\n- **Updated two onboarding notes** in the Wiki to match the 14-day trial cap.\n\nEverything else is healthy. Pick an option below for when to ship the test fix.",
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
      threadId: "thr_tour_webhook",
      status: "completed",
      fromSeq: 301,
      toSeq: 305,
      summary: "Fixed a stale Stripe webhook test and updated two onboarding notes.",
      createdAt: localOvernightIso(3, 12),
      completedAt: localOvernightIso(3, 23),
    },
  };
}
