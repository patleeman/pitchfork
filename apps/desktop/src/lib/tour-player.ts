// Real-time choreographed playback engine strictly for `?embed=1&tour=1`.
// Drives the simulated Pitchfork backend with real LedgerEntry / ThreadRecord /
// ThreadEvent / AttentionItem events so the live Desktop UI animates organically.

import type { TourPlaybackStatus, TourScenario } from "./embed";
import { createStore } from "./store";
import {
  buildTourMonologueAttention,
  buildTourTopics,
  localOvernightIso,
  TOUR_BEAT1_PROMPTS,
  TOUR_BEAT2_PROMPT,
  TOUR_CWD,
  TOUR_HOST,
  TOUR_MODEL,
  TOUR_PROVIDER,
  TOUR_WIKI_CHECKOUT_PATH,
  TOUR_WIKI_COMMIT,
  TOUR_WIKI_ONBOARDING_PATH,
  TOUR_WORKER_IDS,
} from "./tour-fixture";
import type { AttentionItem, LedgerEntry, ThreadEvent, ThreadRecord, Topic } from "./types";

export interface TourBackendAdapter {
  resetTourState(beat: TourScenario, empty?: boolean): void;
  pushLedgerEntry(entry: LedgerEntry): void;
  upsertThread(thread: ThreadRecord, events?: ThreadEvent[]): void;
  appendThreadEvent(threadId: string, event: ThreadEvent): void;
  setAttention(items: AttentionItem[]): void;
  setTopics(nextTopics: Topic[]): void;
  getLatestSeq(): number;
}

export interface TourUiAdapter {
  openWiki(path: string, title: string): void;
  closeBench(): void;
  showMainChat(): void;
  onStateChange?(state: TourPlayerState): void;
}

export interface TourPlayerState {
  beat: TourScenario;
  status: TourPlaybackStatus;
  stepIndex: number;
  stepLabel: string;
  typingText: string;
  typingTarget: string;
  activeWorkers: number;
  reducedMotion: boolean;
  beatProgress: number;
}

interface TourStep {
  atMs: number;
  label: string;
  activeWorkers?: number;
  typePrompt?: { text: string; durationMs: number };
  run: (ctx: StepCtx) => void;
}

interface StepCtx {
  backend: TourBackendAdapter;
  ui: TourUiAdapter;
  nowIso: (offsetMinutes?: number) => string;
  nextSeq: () => number;
  setWorkerStatus: (id: string, patch: Partial<ThreadRecord>) => void;
  updateActiveCount: (count: number) => void;
}

export const INITIAL_TOUR_STATE: TourPlayerState = {
  beat: "tour-fork",
  status: "idle",
  stepIndex: 0,
  stepLabel: "Three agents running in the sidebar — click one to see its work, or hit Play demo.",
  typingText: "",
  typingTarget: "",
  activeWorkers: 3,
  reducedMotion: false,
  beatProgress: 0,
};

export const tourState = createStore<TourPlayerState>(INITIAL_TOUR_STATE);

function detectReducedMotion(): boolean {
  try {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  } catch {
    return false;
  }
}

function nowIsoDefault(offsetMinutes = 0): string {
  return new Date(Date.now() + offsetMinutes * 60_000).toISOString();
}

function makeWorkerRecord(
  id: string,
  forkSeq: number,
  title: string,
  goal: string,
  wikiPaths: string[],
  nowIso: (offsetMinutes?: number) => string,
): ThreadRecord {
  const ts = nowIso(0);
  return {
    id,
    parentId: "main",
    rootAncestorId: "main",
    depth: 1,
    forkRef: `seq:${forkSeq}`,
    title,
    goal,
    role: "worker",
    status: "active",
    interactive: false,
    cwd: TOUR_CWD,
    host: TOUR_HOST,
    wikiCommit: TOUR_WIKI_COMMIT,
    wikiPaths,
    createdAt: ts,
    updatedAt: ts,
  };
}

export const BEAT_DURATION_MS: Record<TourScenario, number> = {
  "tour-fork": 32500,
  "tour-wiki": 14000,
  "tour-monologue": 15000,
};

export function buildBeatSteps(beat: TourScenario): TourStep[] {
  if (beat === "tour-wiki") {
    return [
      {
        atMs: 0,
        label: "Asking Pitchfork to save the billing rules…",
        activeWorkers: 0,
        typePrompt: { text: TOUR_BEAT2_PROMPT, durationMs: 1500 },
        run: (ctx) => {
          ctx.ui.closeBench();
          ctx.ui.showMainChat();
          ctx.backend.resetTourState("tour-wiki", true);
          ctx.backend.setTopics(buildTourTopics(ctx.nowIso, "tour-wiki", 0));
          ctx.backend.pushLedgerEntry({
            seq: ctx.nextSeq(),
            id: "ent_tw_1",
            actor: "human",
            createdAt: ctx.nowIso(-2),
            refs: [],
            kind: "message",
            role: "human",
            text: TOUR_BEAT1_PROMPTS.p1,
          });
          ctx.backend.pushLedgerEntry({
            seq: ctx.nextSeq(),
            id: "ent_tw_2",
            actor: "main",
            createdAt: ctx.nowIso(-1.2),
            refs: [{ target: "ent_tw_1", relation: "replies_to" }],
            kind: "message",
            role: "assistant",
            provider: TOUR_PROVIDER,
            model: TOUR_MODEL,
            text: "Fixed annual promo proration before tax. All 14 checkout tests pass.",
          });
        },
      },
      {
        atMs: 1750,
        label: "Saving the rules to a Markdown page…",
        activeWorkers: 0,
        run: (ctx) => {
          ctx.backend.pushLedgerEntry({
            seq: ctx.nextSeq(),
            id: "ent_tw_3",
            actor: "human",
            createdAt: ctx.nowIso(0),
            refs: [],
            kind: "message",
            role: "human",
            text: TOUR_BEAT2_PROMPT,
          });
          ctx.backend.pushLedgerEntry({
            seq: ctx.nextSeq(),
            id: "ent_tw_4",
            actor: "main",
            createdAt: ctx.nowIso(0),
            refs: [{ target: "ent_tw_3", relation: "replies_to" }],
            kind: "message",
            role: "assistant",
            provider: TOUR_PROVIDER,
            model: TOUR_MODEL,
            text: "Saved those billing rules to **Checkout Pricing Doctrine** so future agents follow them automatically.",
          });
        },
      },
      {
        atMs: 4300,
        label: "Writing Checkout Pricing Doctrine…",
        activeWorkers: 0,
        run: (ctx) => {
          ctx.backend.pushLedgerEntry({
            seq: ctx.nextSeq(),
            id: "ent_tw_5",
            actor: "main",
            createdAt: ctx.nowIso(0),
            refs: [],
            kind: "wiki_commit",
            gitCommit: TOUR_WIKI_COMMIT,
            paths: [TOUR_WIKI_CHECKOUT_PATH],
          });
        },
      },
      {
        atMs: 6400,
        label: "Opened Checkout Pricing Doctrine on the right",
        activeWorkers: 0,
        run: (ctx) => {
          ctx.ui.openWiki(TOUR_WIKI_CHECKOUT_PATH, "Checkout Pricing Doctrine");
        },
      },
      {
        atMs: BEAT_DURATION_MS["tour-wiki"],
        label: "Rules saved to the Wiki",
        activeWorkers: 0,
        run: () => {},
      },
    ];
  }

  if (beat === "tour-monologue") {
    return [
      {
        atMs: 0,
        label: "3:12 AM · Starting overnight check-in",
        activeWorkers: 0,
        run: (ctx) => {
          ctx.ui.closeBench();
          ctx.ui.showMainChat();
          ctx.backend.resetTourState("tour-monologue", true);
          ctx.backend.setTopics(buildTourTopics(ctx.nowIso, "tour-monologue", 0));
        },
      },
      {
        atMs: 1800,
        label: "Checking open projects while you are away…",
        activeWorkers: 0,
        run: (ctx) => {
          ctx.backend.pushLedgerEntry({
            seq: ctx.nextSeq(),
            id: "ent_tm_1",
            actor: "monologue",
            createdAt: localOvernightIso(3, 12),
            refs: [],
            kind: "message",
            role: "assistant",
            visibility: "quiet",
            quiet: true,
            text: "Overnight check-in · Checked open projects at 3:12 AM",
          });
        },
      },
      {
        atMs: 3900,
        label: "Fixing a flaky Stripe webhook test…",
        activeWorkers: 1,
        run: (ctx) => {
          const forkSeq = ctx.nextSeq();
          const worker = makeWorkerRecord(
            TOUR_WORKER_IDS.webhook,
            forkSeq,
            "Stripe webhook test fix",
            "Repair the flaky Stripe webhook retry test after the overnight dependency bump.",
            ["/projects/northstar/billing.md"],
            () => localOvernightIso(3, 13),
          );
          ctx.backend.upsertThread(worker, [
            {
              seq: 1,
              ts: localOvernightIso(3, 13),
              kind: "message",
              actor: "human",
              text: "Investigate and fix the flaky Stripe webhook retry test.",
            },
            {
              seq: 2,
              ts: localOvernightIso(3, 14),
              kind: "tool_call",
              callId: "tc_tm_test",
              tool: "run_tests",
              input: { command: "stripe webhook retry test" },
            },
          ]);
          ctx.backend.pushLedgerEntry({
            seq: forkSeq,
            id: "ent_tm_2",
            actor: "main",
            createdAt: localOvernightIso(3, 13),
            refs: [],
            kind: "thread_fork",
            threadId: TOUR_WORKER_IDS.webhook,
            title: worker.title,
            goal: worker.goal,
            role: "worker",
            provider: TOUR_PROVIDER,
            model: TOUR_MODEL,
            host: TOUR_HOST,
            cwd: TOUR_CWD,
          });
          ctx.updateActiveCount(1);
        },
      },
      {
        atMs: 6500,
        label: "Webhook retry test passes 10/10",
        activeWorkers: 0,
        run: (ctx) => {
          ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.webhook, {
            seq: 3,
            ts: localOvernightIso(3, 21),
            kind: "tool_result",
            callId: "tc_tm_test",
            tool: "run_tests",
            ok: true,
            summary: "Passed 10 consecutive runs",
            output: "Clock fixture frozen consistently across retries.",
          });
          ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.webhook, {
            seq: 4,
            ts: localOvernightIso(3, 21),
            kind: "message",
            actor: "assistant",
            text: "Updated mock timestamp clock in webhook retry test. Suite passes 10/10 runs.",
          });
          ctx.setWorkerStatus(TOUR_WORKER_IDS.webhook, {
            status: "landed",
            landSummary:
              "Updated mock timestamp clock in webhook retry test. Suite passes 10/10 runs.",
            sealedAt: localOvernightIso(3, 21),
            updatedAt: localOvernightIso(3, 21),
          });
          ctx.backend.pushLedgerEntry({
            seq: ctx.nextSeq(),
            id: "ent_tm_3",
            actor: "main",
            createdAt: localOvernightIso(3, 21),
            refs: [],
            kind: "thread_land",
            threadId: TOUR_WORKER_IDS.webhook,
            summary: "Updated mock timestamp clock in webhook retry test. Suite passes 10/10 runs.",
            landedBy: "main",
          });
          ctx.updateActiveCount(0);
        },
      },
      {
        atMs: 8700,
        label: "Updated two onboarding notes in the Wiki",
        activeWorkers: 0,
        run: (ctx) => {
          ctx.backend.pushLedgerEntry({
            seq: ctx.nextSeq(),
            id: "ent_tm_4",
            actor: "main",
            createdAt: localOvernightIso(3, 23),
            refs: [],
            kind: "wiki_commit",
            gitCommit: TOUR_WIKI_COMMIT,
            paths: [TOUR_WIKI_ONBOARDING_PATH],
          });
        },
      },
      {
        atMs: 10900,
        label: "One decision left for morning — pick an option above",
        activeWorkers: 0,
        run: (ctx) => {
          const briefSeq = ctx.nextSeq();
          ctx.backend.pushLedgerEntry({
            seq: briefSeq,
            id: "ent_305",
            actor: "main",
            createdAt: ctx.nowIso(0),
            refs: [],
            kind: "message",
            role: "assistant",
            provider: TOUR_PROVIDER,
            model: TOUR_MODEL,
            text: "**Overnight check-in**\n\nWhile you were away, I checked your open projects and handled two things:\n\n- **Fixed a stale Stripe webhook test** that started failing after a dependency bump.\n- **Updated two onboarding notes** in the Wiki to match the 14-day trial cap.\n\nEverything else is healthy. Pick an option below for when to ship the test fix.",
          });
          ctx.backend.setAttention([
            {
              ...buildTourMonologueAttention(ctx.nowIso),
              anchorEntrySeq: briefSeq,
            },
          ]);
        },
      },
      {
        atMs: BEAT_DURATION_MS["tour-monologue"],
        label: "Done — try clicking Ship now or Hold for Monday above",
        activeWorkers: 0,
        run: () => {},
      },
    ];
  }

  // Beat 1: Three simulated agents working simultaneously (~30s, readable pacing)
  return [
    {
      atMs: 0,
      label: "Sending task 1…",
      activeWorkers: 0,
      typePrompt: { text: TOUR_BEAT1_PROMPTS.p1, durationMs: 1350 },
      run: (ctx) => {
        ctx.ui.closeBench();
        ctx.ui.showMainChat();
        ctx.backend.resetTourState("tour-fork", true);
        ctx.backend.setTopics(buildTourTopics(ctx.nowIso, "tour-fork", 0));
      },
    },
    {
      atMs: 1550,
      label: "Task 1 running in the sidebar · Annual promo fix",
      activeWorkers: 1,
      run: (ctx) => {
        const msgSeq = ctx.nextSeq();
        ctx.backend.pushLedgerEntry({
          seq: msgSeq,
          id: "ent_tf_1",
          actor: "human",
          createdAt: ctx.nowIso(0),
          refs: [],
          kind: "message",
          role: "human",
          text: TOUR_BEAT1_PROMPTS.p1,
        });
        ctx.backend.pushLedgerEntry({
          seq: ctx.nextSeq(),
          id: "ent_tf_2",
          actor: "main",
          createdAt: ctx.nowIso(0),
          refs: [{ target: "ent_tf_1", relation: "replies_to" }],
          kind: "message",
          role: "assistant",
          provider: TOUR_PROVIDER,
          model: TOUR_MODEL,
          text: "Started **Annual promo fix** in the background—chat is still open if you need anything else.",
        });
        const forkSeq = ctx.nextSeq();
        const w1 = makeWorkerRecord(
          TOUR_WORKER_IDS.promo,
          forkSeq,
          "Annual promo fix",
          "Fix promo code proration on annual checkout plans and run tests.",
          [TOUR_WIKI_CHECKOUT_PATH],
          ctx.nowIso,
        );
        ctx.backend.upsertThread(w1, [
          {
            seq: 1,
            ts: ctx.nowIso(0),
            kind: "message",
            actor: "human",
            text: TOUR_BEAT1_PROMPTS.p1,
          },
          {
            seq: 2,
            ts: ctx.nowIso(0),
            kind: "tool_call",
            callId: "tc_w1_read",
            tool: "read_file",
            input: { path: "src/checkout/totals.ts" },
          },
        ]);
        ctx.backend.pushLedgerEntry({
          seq: forkSeq,
          id: "ent_tf_3",
          actor: "main",
          createdAt: ctx.nowIso(0),
          refs: [],
          kind: "thread_fork",
          threadId: w1.id,
          title: w1.title,
          goal: w1.goal,
          role: "worker",
          provider: TOUR_PROVIDER,
          model: TOUR_MODEL,
          host: TOUR_HOST,
          cwd: TOUR_CWD,
        });
        ctx.updateActiveCount(1);
      },
    },
    {
      atMs: 3950,
      label: "Sending task 2 while task 1 keeps running…",
      activeWorkers: 1,
      typePrompt: { text: TOUR_BEAT1_PROMPTS.p2, durationMs: 1350 },
      run: () => {},
    },
    {
      atMs: 5500,
      label: "Two tasks running side by side",
      activeWorkers: 2,
      run: (ctx) => {
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.promo, {
          seq: 3,
          ts: ctx.nowIso(0),
          kind: "tool_result",
          callId: "tc_w1_read",
          tool: "read_file",
          ok: true,
          summary: "Found discount applied after tax",
          output: "applyPromoDiscount() runs after tax calculation instead of before.",
        });
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.promo, {
          seq: 4,
          ts: ctx.nowIso(0),
          kind: "tool_call",
          callId: "tc_w1_edit",
          tool: "edit_file",
          input: { path: "src/checkout/totals.ts" },
        });
        ctx.backend.pushLedgerEntry({
          seq: ctx.nextSeq(),
          id: "ent_tf_4",
          actor: "human",
          createdAt: ctx.nowIso(0),
          refs: [],
          kind: "message",
          role: "human",
          text: TOUR_BEAT1_PROMPTS.p2,
        });
        ctx.backend.pushLedgerEntry({
          seq: ctx.nextSeq(),
          id: "ent_tf_5",
          actor: "main",
          createdAt: ctx.nowIso(0),
          refs: [{ target: "ent_tf_4", relation: "replies_to" }],
          kind: "message",
          role: "assistant",
          provider: TOUR_PROVIDER,
          model: TOUR_MODEL,
          text: "Kicked off **Team tier pricing copy** in the background too.",
        });
        const forkSeq = ctx.nextSeq();
        const w2 = makeWorkerRecord(
          TOUR_WORKER_IDS.copy,
          forkSeq,
          "Team tier pricing copy",
          "Draft clear pricing page copy for the new Team tier.",
          ["/domains/writing-style.md"],
          ctx.nowIso,
        );
        ctx.backend.upsertThread(w2, [
          {
            seq: 1,
            ts: ctx.nowIso(0),
            kind: "message",
            actor: "human",
            text: TOUR_BEAT1_PROMPTS.p2,
          },
          {
            seq: 2,
            ts: ctx.nowIso(0),
            kind: "tool_call",
            callId: "tc_w2_read",
            tool: "read_file",
            input: { path: "plans/team-tier-pricing.md" },
          },
        ]);
        ctx.backend.pushLedgerEntry({
          seq: forkSeq,
          id: "ent_tf_6",
          actor: "main",
          createdAt: ctx.nowIso(0),
          refs: [],
          kind: "thread_fork",
          threadId: w2.id,
          title: w2.title,
          goal: w2.goal,
          role: "worker",
          provider: TOUR_PROVIDER,
          model: TOUR_MODEL,
          host: TOUR_HOST,
          cwd: TOUR_CWD,
        });
        ctx.updateActiveCount(2);
      },
    },
    {
      atMs: 7900,
      label: "Sending task 3…",
      activeWorkers: 2,
      typePrompt: { text: TOUR_BEAT1_PROMPTS.p3, durationMs: 1350 },
      run: () => {},
    },
    {
      atMs: 9450,
      label: "All three tasks running in the sidebar",
      activeWorkers: 3,
      run: (ctx) => {
        ctx.backend.pushLedgerEntry({
          seq: ctx.nextSeq(),
          id: "ent_tf_7",
          actor: "human",
          createdAt: ctx.nowIso(0),
          refs: [],
          kind: "message",
          role: "human",
          text: TOUR_BEAT1_PROMPTS.p3,
        });
        ctx.backend.pushLedgerEntry({
          seq: ctx.nextSeq(),
          id: "ent_tf_8",
          actor: "main",
          createdAt: ctx.nowIso(0),
          refs: [{ target: "ent_tf_7", relation: "replies_to" }],
          kind: "message",
          role: "assistant",
          provider: TOUR_PROVIDER,
          model: TOUR_MODEL,
          text: "Started **Stripe webhook retry audit** as well—all three are running in the sidebar now.",
        });
        const forkSeq = ctx.nextSeq();
        const w3 = makeWorkerRecord(
          TOUR_WORKER_IDS.webhook,
          forkSeq,
          "Stripe webhook retry audit",
          "Audit the Stripe webhook retry tests and eliminate timing flakes.",
          ["/projects/northstar/billing.md"],
          ctx.nowIso,
        );
        ctx.backend.upsertThread(w3, [
          {
            seq: 1,
            ts: ctx.nowIso(0),
            kind: "message",
            actor: "human",
            text: TOUR_BEAT1_PROMPTS.p3,
          },
          {
            seq: 2,
            ts: ctx.nowIso(0),
            kind: "tool_call",
            callId: "tc_w3_read",
            tool: "read_file",
            input: { path: "tests/stripe-webhook-retries.test.ts" },
          },
        ]);
        ctx.backend.pushLedgerEntry({
          seq: forkSeq,
          id: "ent_tf_9",
          actor: "main",
          createdAt: ctx.nowIso(0),
          refs: [],
          kind: "thread_fork",
          threadId: w3.id,
          title: w3.title,
          goal: w3.goal,
          role: "worker",
          provider: TOUR_PROVIDER,
          model: TOUR_MODEL,
          host: TOUR_HOST,
          cwd: TOUR_CWD,
        });
        ctx.updateActiveCount(3);
      },
    },
    {
      atMs: 11850,
      label: "All three agents working — you can click any of them",
      activeWorkers: 3,
      run: (ctx) => {
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.copy, {
          seq: 3,
          ts: ctx.nowIso(0),
          kind: "tool_result",
          callId: "tc_w2_read",
          tool: "read_file",
          ok: true,
          summary: "Loaded Team plan limits and 20% annual discount",
          output: "Team: $49/seat/month billed annually.",
        });
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.copy, {
          seq: 4,
          ts: ctx.nowIso(0),
          kind: "tool_call",
          callId: "tc_w2_edit",
          tool: "edit_file",
          input: { path: "plans/team-tier-pricing.md" },
        });
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.promo, {
          seq: 5,
          ts: ctx.nowIso(0),
          kind: "tool_result",
          callId: "tc_w1_edit",
          tool: "edit_file",
          ok: true,
          summary: "Moved promo proration before tax calculation",
          output: "Updated totals.ts to prorate annual promo discounts before tax.",
        });
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.promo, {
          seq: 6,
          ts: ctx.nowIso(0),
          kind: "tool_call",
          callId: "tc_w1_test",
          tool: "run_tests",
          input: { command: "checkout totals tests" },
        });
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.webhook, {
          seq: 3,
          ts: ctx.nowIso(0),
          kind: "tool_result",
          callId: "tc_w3_read",
          tool: "read_file",
          ok: true,
          summary: "Spotted un-frozen Date.now() in retry backoff test",
          output: "Backoff assertion depends on wall-clock drift.",
        });
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.webhook, {
          seq: 4,
          ts: ctx.nowIso(0),
          kind: "tool_call",
          callId: "tc_w3_test",
          tool: "run_tests",
          input: { command: "stripe webhook retry suite" },
        });
      },
    },
    {
      atMs: 14000,
      label: "Asking a quick question while they run…",
      activeWorkers: 3,
      typePrompt: { text: TOUR_BEAT1_PROMPTS.p4, durationMs: 1500 },
      run: () => {},
    },
    {
      atMs: 15750,
      label: "Chat stays open while all three work",
      activeWorkers: 3,
      run: (ctx) => {
        ctx.backend.pushLedgerEntry({
          seq: ctx.nextSeq(),
          id: "ent_tf_10",
          actor: "human",
          createdAt: ctx.nowIso(0),
          refs: [],
          kind: "message",
          role: "human",
          text: TOUR_BEAT1_PROMPTS.p4,
        });
      },
    },
    {
      atMs: 16350,
      label: "Answered right away — all three still running",
      activeWorkers: 3,
      run: (ctx) => {
        ctx.backend.pushLedgerEntry({
          seq: ctx.nextSeq(),
          id: "ent_tf_11",
          actor: "main",
          createdAt: ctx.nowIso(0),
          refs: [{ target: "ent_tf_10", relation: "replies_to" }],
          kind: "message",
          role: "assistant",
          provider: TOUR_PROVIDER,
          model: TOUR_MODEL,
          text: "Yes—14 days max, set in your Billing rules.",
        });
      },
    },
    {
      atMs: 19100,
      label: "Checks passing across all three agents…",
      activeWorkers: 3,
      run: (ctx) => {
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.copy, {
          seq: 5,
          ts: ctx.nowIso(0),
          kind: "tool_result",
          callId: "tc_w2_edit",
          tool: "edit_file",
          ok: true,
          summary: "Drafted headline, annual savings line, and FAQ",
          output: "Saved concise plain-English Team tier pricing copy.",
        });
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.promo, {
          seq: 7,
          ts: ctx.nowIso(0),
          kind: "tool_result",
          callId: "tc_w1_test",
          tool: "run_tests",
          ok: true,
          summary: "14 checkout tests passed",
          output: "All annual and monthly promo cases passed.",
        });
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.webhook, {
          seq: 5,
          ts: ctx.nowIso(0),
          kind: "tool_result",
          callId: "tc_w3_test",
          tool: "run_tests",
          ok: true,
          summary: "Retry flake fixed · 10/10 runs pass",
          output: "Froze clock fixture across Stripe retry intervals.",
        });
      },
    },
    {
      atMs: 21600,
      label: "Team tier pricing copy finished · 2 still running",
      activeWorkers: 2,
      run: (ctx) => {
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.copy, {
          seq: 6,
          ts: ctx.nowIso(0),
          kind: "message",
          actor: "assistant",
          text: "Drafted Team tier headline, annual savings line, and FAQ summary in plain English.",
        });
        ctx.setWorkerStatus(TOUR_WORKER_IDS.copy, {
          status: "landed",
          landSummary: "Drafted Team tier headline, annual savings line, and FAQ summary.",
          sealedAt: ctx.nowIso(0),
          updatedAt: ctx.nowIso(0),
        });
        ctx.backend.pushLedgerEntry({
          seq: ctx.nextSeq(),
          id: "ent_tf_12",
          actor: "main",
          createdAt: ctx.nowIso(0),
          refs: [],
          kind: "thread_land",
          threadId: TOUR_WORKER_IDS.copy,
          summary: "Drafted Team tier headline, annual savings line, and FAQ summary.",
          landedBy: "main",
        });
        ctx.updateActiveCount(2);
      },
    },
    {
      atMs: 24100,
      label: "Annual promo fix finished · 1 still running",
      activeWorkers: 1,
      run: (ctx) => {
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.promo, {
          seq: 8,
          ts: ctx.nowIso(0),
          kind: "message",
          actor: "assistant",
          text: "Fixed annual promo proration before tax. All 14 checkout tests pass.",
        });
        ctx.setWorkerStatus(TOUR_WORKER_IDS.promo, {
          status: "landed",
          landSummary: "Fixed annual promo proration before tax. All 14 checkout tests pass.",
          sealedAt: ctx.nowIso(0),
          updatedAt: ctx.nowIso(0),
        });
        ctx.backend.pushLedgerEntry({
          seq: ctx.nextSeq(),
          id: "ent_tf_13",
          actor: "main",
          createdAt: ctx.nowIso(0),
          refs: [],
          kind: "thread_land",
          threadId: TOUR_WORKER_IDS.promo,
          summary: "Fixed annual promo proration before tax. All 14 checkout tests pass.",
          landedBy: "main",
        });
        ctx.updateActiveCount(1);
      },
    },
    {
      atMs: 26600,
      label: "All three tasks finished",
      activeWorkers: 0,
      run: (ctx) => {
        ctx.backend.appendThreadEvent(TOUR_WORKER_IDS.webhook, {
          seq: 6,
          ts: ctx.nowIso(0),
          kind: "message",
          actor: "assistant",
          text: "Stripe webhook retry flake fixed. Mock clock frozen; 10/10 runs pass.",
        });
        ctx.setWorkerStatus(TOUR_WORKER_IDS.webhook, {
          status: "landed",
          landSummary: "Stripe webhook retry flake fixed. Suite passes 10/10 runs.",
          sealedAt: ctx.nowIso(0),
          updatedAt: ctx.nowIso(0),
        });
        ctx.backend.pushLedgerEntry({
          seq: ctx.nextSeq(),
          id: "ent_tf_14",
          actor: "main",
          createdAt: ctx.nowIso(0),
          refs: [],
          kind: "thread_land",
          threadId: TOUR_WORKER_IDS.webhook,
          summary: "Stripe webhook retry flake fixed. Suite passes 10/10 runs.",
          landedBy: "main",
        });
        ctx.updateActiveCount(0);
      },
    },
    {
      atMs: 27800,
      label: "All three finished — summary posted in chat",
      activeWorkers: 0,
      run: (ctx) => {
        ctx.backend.pushLedgerEntry({
          seq: ctx.nextSeq(),
          id: "ent_tf_15",
          actor: "main",
          createdAt: ctx.nowIso(0),
          refs: [],
          kind: "message",
          role: "assistant",
          provider: TOUR_PROVIDER,
          model: TOUR_MODEL,
          text: "All 3 agents merged:\n\n- **Team tier pricing copy** is ready for launch review.\n- **Annual promo fix** prorates before tax (14 tests pass).\n- **Stripe webhook retry audit** fixed the timing flake (10/10 runs pass).",
        });
      },
    },
    {
      atMs: BEAT_DURATION_MS["tour-fork"],
      label: "Part 1 complete",
      activeWorkers: 0,
      run: () => {},
    },
  ];
}

export interface TourPlayerOptions {
  backend: TourBackendAdapter;
  ui: TourUiAdapter;
  nowIso?: (offsetMinutes?: number) => string;
  reducedMotion?: boolean;
  /** Auto-advance Beat 1 → Beat 2 → Beat 3 during Play (default true). */
  autoAdvanceBeats?: boolean;
}

export interface TourPlayer {
  play(beat?: TourScenario, opts?: { autoAdvance?: boolean }): void;
  pause(): void;
  resume(): void;
  replay(beat?: TourScenario): void;
  selectBeat(beat: TourScenario, opts?: { autoplay?: boolean }): void;
  markDecisionResolved(optionLabel?: string): void;
  getState(): TourPlayerState;
  getPendingTimerCount(): number;
  destroy(): void;
}

const BEAT_ORDER: readonly TourScenario[] = ["tour-fork", "tour-wiki", "tour-monologue"];

export function createTourPlayer(options: TourPlayerOptions): TourPlayer {
  const { backend, ui } = options;
  const nowIso = options.nowIso ?? nowIsoDefault;
  const reducedMotion = options.reducedMotion ?? detectReducedMotion();
  const defaultAutoAdvance = options.autoAdvanceBeats ?? true;

  let disposed = false;
  let currentBeat: TourScenario = "tour-fork";
  let steps: TourStep[] = buildBeatSteps("tour-fork");
  let nextStepIdx = 0;
  let elapsedMs = 0;
  let lastTickWallMs = 0;
  let autoAdvance = defaultAutoAdvance;
  let decisionResolved = false;
  let decisionLabel = "";
  let activeTyping: {
    text: string;
    durationMs: number;
    startedAtMs: number;
    elapsedMs: number;
  } | null = null;
  const threadsById = new Map<string, ThreadRecord>();

  let stepTimer: ReturnType<typeof setTimeout> | null = null;
  let progressTimer: ReturnType<typeof setInterval> | null = null;
  const typingTimers = new Set<ReturnType<typeof setTimeout>>();

  const clearAllTimers = () => {
    if (stepTimer !== null) {
      clearTimeout(stepTimer);
      stepTimer = null;
    }
    if (progressTimer !== null) {
      clearInterval(progressTimer);
      progressTimer = null;
    }
    for (const t of typingTimers) clearTimeout(t);
    typingTimers.clear();
  };

  const publish = (patch: Partial<TourPlayerState>) => {
    if (disposed) return;
    tourState.set((prev) => {
      const next = { ...prev, ...patch };
      ui.onStateChange?.(next);
      return next;
    });
  };

  const makeCtx = (): StepCtx => ({
    backend: {
      ...backend,
      upsertThread(thread, events) {
        threadsById.set(thread.id, thread);
        backend.upsertThread(thread, events);
      },
      resetTourState(beat, empty) {
        threadsById.clear();
        backend.resetTourState(beat, empty);
      },
    },
    ui,
    nowIso,
    nextSeq: () => backend.getLatestSeq() + 1,
    setWorkerStatus(id, patch) {
      const existing = threadsById.get(id);
      if (!existing) return;
      const updated: ThreadRecord = { ...existing, ...patch };
      threadsById.set(id, updated);
      backend.upsertThread(updated);
    },
    updateActiveCount(count) {
      backend.setTopics(buildTourTopics(nowIso, currentBeat, count));
    },
  });

  const startTypingAnimation = (text: string, durationMs: number, initialElapsedMs = 0) => {
    for (const t of typingTimers) clearTimeout(t);
    typingTimers.clear();
    if (reducedMotion || durationMs <= 0 || initialElapsedMs >= durationMs) {
      activeTyping = null;
      publish({ typingText: text, typingTarget: text });
      return;
    }
    const chars = Math.max(1, text.length);
    const frameCount = Math.min(18, chars);
    const stepMs = Math.max(20, Math.floor(durationMs / frameCount));
    const initialFrame = Math.min(frameCount, Math.floor(initialElapsedMs / stepMs));
    const initialSlice = initialFrame > 0 ? Math.ceil((initialFrame / frameCount) * chars) : 0;
    activeTyping = {
      text,
      durationMs,
      startedAtMs: Date.now() - initialElapsedMs,
      elapsedMs: initialElapsedMs,
    };
    publish({ typingText: text.slice(0, initialSlice), typingTarget: text });
    for (let i = initialFrame + 1; i <= frameCount; i += 1) {
      const sliceEnd = Math.ceil((i / frameCount) * chars);
      const delay = Math.max(0, i * stepMs - initialElapsedMs);
      const t = setTimeout(() => {
        typingTimers.delete(t);
        if (disposed || tourState.get().status !== "playing") return;
        const done = i === frameCount;
        if (done) activeTyping = null;
        publish({ typingText: text.slice(0, sliceEnd), typingTarget: text });
      }, delay);
      typingTimers.add(t);
    }
  };

  const monologueEndedLabel = () =>
    decisionResolved
      ? decisionLabel
        ? `Done — saved "${decisionLabel}"`
        : "Done — decision saved"
      : "Done — try clicking Ship now or Hold for Monday above";

  const scheduleNext = () => {
    if (disposed) return;
    if (nextStepIdx >= steps.length) {
      const idx = BEAT_ORDER.indexOf(currentBeat);
      const nextBeat = BEAT_ORDER[idx + 1];
      if (autoAdvance && nextBeat) {
        startBeat(nextBeat, true);
        return;
      }
      activeTyping = null;
      clearAllTimers();
      publish({
        status: "ended",
        typingText: "",
        typingTarget: "",
        beatProgress: 1,
        stepLabel:
          currentBeat === "tour-monologue"
            ? monologueEndedLabel()
            : `Part ${idx + 1} complete — click Replay or pick another step`,
      });
      return;
    }

    const step = steps[nextStepIdx]!;
    const delay = Math.max(0, step.atMs - elapsedMs);
    lastTickWallMs = Date.now();
    stepTimer = setTimeout(() => {
      stepTimer = null;
      if (disposed || tourState.get().status !== "playing") return;
      elapsedMs = step.atMs;
      const idx = nextStepIdx;
      nextStepIdx += 1;

      const ctx = makeCtx();
      step.run(ctx);
      if (step.typePrompt) {
        startTypingAnimation(step.typePrompt.text, step.typePrompt.durationMs);
      } else {
        activeTyping = null;
        if (tourState.get().typingTarget) {
          publish({ typingText: "", typingTarget: "" });
        }
      }
      const totalMs = BEAT_DURATION_MS[currentBeat];
      const nextLabel =
        currentBeat === "tour-monologue" && idx === steps.length - 1
          ? monologueEndedLabel()
          : step.label;
      publish({
        stepIndex: idx,
        stepLabel: nextLabel,
        ...(step.activeWorkers !== undefined ? { activeWorkers: step.activeWorkers } : {}),
        beatProgress: Math.min(1, elapsedMs / totalMs),
      });
      scheduleNext();
    }, delay);
  };

  const startProgressInterval = () => {
    if (progressTimer !== null) clearInterval(progressTimer);
    if (reducedMotion) return;
    progressTimer = setInterval(() => {
      if (disposed || tourState.get().status !== "playing") return;
      const now = Date.now();
      const approxElapsed = elapsedMs + Math.max(0, now - lastTickWallMs);
      const totalMs = BEAT_DURATION_MS[currentBeat];
      publish({ beatProgress: Math.min(1, approxElapsed / totalMs) });
    }, 180);
  };

  const startBeat = (beat: TourScenario, keepAutoAdvance: boolean) => {
    clearAllTimers();
    currentBeat = beat;
    steps = buildBeatSteps(beat);
    nextStepIdx = 0;
    elapsedMs = 0;
    activeTyping = null;
    if (beat === "tour-monologue") {
      decisionResolved = false;
      decisionLabel = "";
    }
    autoAdvance = keepAutoAdvance;
    threadsById.clear();
    publish({
      beat,
      status: "playing",
      stepIndex: 0,
      stepLabel:
        beat === "tour-fork"
          ? "Starting the three-task demo…"
          : beat === "tour-wiki"
            ? "Opening the Wiki demo…"
            : "Starting the overnight check-in…",
      typingText: "",
      typingTarget: "",
      activeWorkers: 0,
      reducedMotion,
      beatProgress: 0,
    });
    startProgressInterval();
    scheduleNext();
  };

  const idleSnapshotLabel = (beat: TourScenario): string => {
    if (beat === "tour-wiki") {
      return "Rule saved — hit Play demo to replay.";
    }
    if (beat === "tour-monologue") {
      return decisionResolved
        ? decisionLabel
          ? `Decision saved — ${decisionLabel}`
          : "Decision saved — click Play demo to replay"
        : "Overnight check-in ready — try clicking Ship now or Hold for Monday above.";
    }
    return "Three agents running in the sidebar — click one to see its work, or hit Play demo.";
  };

  const selectBeat = (beat: TourScenario, opts?: { autoplay?: boolean }) => {
    clearAllTimers();
    currentBeat = beat;
    steps = buildBeatSteps(beat);
    nextStepIdx = 0;
    elapsedMs = 0;
    activeTyping = null;
    decisionResolved = false;
    decisionLabel = "";
    threadsById.clear();
    if (opts?.autoplay) {
      startBeat(beat, defaultAutoAdvance);
      return;
    }
    backend.resetTourState(beat, false);
    if (beat === "tour-wiki") {
      ui.showMainChat();
      ui.openWiki(TOUR_WIKI_CHECKOUT_PATH, "Checkout Pricing Doctrine");
    } else {
      ui.closeBench();
      ui.showMainChat();
    }
    publish({
      beat,
      status: "idle",
      stepIndex: 0,
      stepLabel: idleSnapshotLabel(beat),
      typingText: "",
      typingTarget: "",
      activeWorkers: beat === "tour-fork" ? 3 : 0,
      reducedMotion,
      beatProgress: 0,
    });
  };

  // Initialize cleanly into Beat 1 peak snapshot (3 active agents visible before Play!)
  publish({
    beat: "tour-fork",
    status: "idle",
    stepIndex: 0,
    stepLabel: idleSnapshotLabel("tour-fork"),
    typingText: "",
    typingTarget: "",
    activeWorkers: 3,
    reducedMotion,
    beatProgress: 0,
  });

  return {
    play(beat, opts) {
      const state = tourState.get();
      if (!beat && state.status === "paused") {
        this.resume();
        return;
      }
      const target = beat ?? currentBeat;
      startBeat(target, opts?.autoAdvance ?? defaultAutoAdvance);
    },
    pause() {
      if (tourState.get().status !== "playing") return;
      const now = Date.now();
      elapsedMs = Math.min(
        BEAT_DURATION_MS[currentBeat],
        elapsedMs + Math.max(0, now - lastTickWallMs),
      );
      if (activeTyping) {
        activeTyping.elapsedMs = Math.min(
          activeTyping.durationMs,
          Math.max(0, now - activeTyping.startedAtMs),
        );
      }
      clearAllTimers();
      publish({ status: "paused" });
    },
    resume() {
      if (disposed || tourState.get().status !== "paused") return;
      lastTickWallMs = Date.now();
      publish({ status: "playing" });
      if (activeTyping) {
        startTypingAnimation(activeTyping.text, activeTyping.durationMs, activeTyping.elapsedMs);
      }
      startProgressInterval();
      scheduleNext();
    },
    replay(beat) {
      startBeat(beat ?? "tour-fork", defaultAutoAdvance);
    },
    selectBeat,
    markDecisionResolved(optionLabel) {
      decisionResolved = true;
      decisionLabel = optionLabel?.trim() ?? "";
      if (currentBeat !== "tour-monologue") return;
      const st = tourState.get();
      if (st.status === "ended") {
        publish({ stepLabel: monologueEndedLabel() });
      } else if (st.status === "idle") {
        publish({ stepLabel: idleSnapshotLabel("tour-monologue") });
      } else {
        publish({
          stepLabel: decisionLabel ? `Decision saved · ${decisionLabel}` : "Decision saved",
        });
      }
    },
    getState: () => tourState.get(),
    getPendingTimerCount: () =>
      (stepTimer !== null ? 1 : 0) + (progressTimer !== null ? 1 : 0) + typingTimers.size,
    destroy() {
      disposed = true;
      activeTyping = null;
      clearAllTimers();
    },
  };
}
