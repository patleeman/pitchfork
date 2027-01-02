// In-memory demo backend implementing the exact fkd wire contract so ?demo=1
// (and automatic offline fallback) exercises every UI path without mocks in components.

import { canAck } from "./attention";
import { deriveStatusBoard } from "./status-board";
import type { RawRequest, RawResponse, Transport } from "./transport";
import type {
  ApprovalRecord,
  AttentionItem,
  DesignDetail,
  ExtensionManifest,
  InboxSnapshot,
  LedgerEntry,
  LedgerTag,
  ModelInfo,
  PageComment,
  PageDetail,
  PageRevision,
  ProviderCatalogEntry,
  ProviderStatus,
  QueuedMessage,
  ServerEvent,
  ThreadEvent,
  ThreadRecord,
  Topic,
  WikiProposalRecord,
  WikiTreeEntry,
} from "./types";

const nowIso = (offsetMinutes = 0) => new Date(Date.now() + offsetMinutes * 60_000).toISOString();

function json(body: unknown, status = 200): RawResponse {
  return { status, contentType: "application/json", body: JSON.stringify(body) };
}

export interface TourBackendControls {
  setTourBeat: (beat: TourScenario) => void;
  resetTourState: (beat: TourScenario, empty?: boolean) => void;
  pushLedgerEntry: (entry: LedgerEntry) => void;
  upsertThread: (thread: ThreadRecord, events?: ThreadEvent[]) => void;
  appendThreadEvent: (threadId: string, event: ThreadEvent) => void;
  setAttention: (items: AttentionItem[]) => void;
  setTopics: (nextTopics: Topic[]) => void;
  getLatestSeq: () => number;
}

export interface DemoBackend {
  transport: Transport;
  subscribe(listener: (event: ServerEvent) => void): { close(): void };
  setTourBeat?: (beat: TourScenario) => void;
  tourControls?: TourBackendControls;
}

import { DEMO_DESIGN_HTML } from "./demo-screens";
import type { TourScenario } from "./embed";
import { buildStressDataset, isStressFixtureRequested } from "./stress-fixture";
import {
  buildTourDataset,
  isTourFixtureRequested,
  TOUR_ATTENTION_DECISION_ID,
} from "./tour-fixture";

export type DemoFixtureKind = "default" | "stress" | "tour";
export { DEMO_DESIGN_HTML };

export interface DemoBackendOptions {
  fixture?: DemoFixtureKind;
  tourBeat?: TourScenario;
}

export function createDemoBackend(options?: DemoBackendOptions): DemoBackend {
  const fixture: DemoFixtureKind =
    options?.fixture ??
    (isTourFixtureRequested() ? "tour" : isStressFixtureRequested() ? "stress" : "default");
  const listeners = new Set<(event: ServerEvent) => void>();
  const emit = (event: ServerEvent) => {
    for (const listener of listeners) listener(event);
  };

  // Every simulated step belongs to this subscription. Closing the socket or
  // discarding a worker cancels its pending timers so no late demo events leak.
  let simulationDisposed = false;
  const simulationTimers = new Set<ReturnType<typeof setTimeout>>();
  const threadTimers = new Map<string, Set<ReturnType<typeof setTimeout>>>();
  const activeTurnIds = new Map<string, number>();
  let nextTurnId = 1;
  const activeWorkerOwners = new Map<string, { ownerId: string; turnId: number }>();
  function scheduleSimulation(
    callback: () => void,
    delay: number,
    threadIds: readonly string[] = [],
  ) {
    const timer = setTimeout(() => {
      simulationTimers.delete(timer);
      for (const tid of threadIds) {
        const set = threadTimers.get(tid);
        set?.delete(timer);
        if (set && set.size === 0) threadTimers.delete(tid);
      }
      if (simulationDisposed || listeners.size === 0) return;
      callback();
    }, delay);
    simulationTimers.add(timer);
    for (const tid of threadIds) {
      let set = threadTimers.get(tid);
      if (!set) {
        set = new Set();
        threadTimers.set(tid, set);
      }
      set.add(timer);
    }
  }
  function clearWorkerOwnershipForTurn(ownerId: string, turnId: number) {
    for (const [workerId, owned] of activeWorkerOwners) {
      if (owned.ownerId === ownerId && owned.turnId === turnId) {
        activeWorkerOwners.delete(workerId);
      }
    }
  }
  function cancelThreadTimers(threadId: string) {
    const set = threadTimers.get(threadId);
    if (set) {
      for (const timer of set) {
        clearTimeout(timer);
        simulationTimers.delete(timer);
      }
      threadTimers.delete(threadId);
    }
    demoActiveTurns.delete(threadId);
    const activeTurnId = activeTurnIds.get(threadId);
    if (activeTurnId !== undefined) {
      activeTurnIds.delete(threadId);
      clearWorkerOwnershipForTurn(threadId, activeTurnId);
    }
  }

  let latestSeq = 19079;
  let wikiCommit = "a4f82c19d3e0";

  const threads: Record<string, ThreadRecord> = {
    thr_canvas_zoom: {
      id: "thr_canvas_zoom",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:19065",
      title: "Canvas zoom physics",
      goal: "Verify pointer-centered wheel zoom and Space-drag over live design iframes.",
      role: "supervisor",
      status: "active",
      interactive: true,
      cwd: "/workspace/pitchfork",
      host: "atlas",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      createdAt: nowIso(-42),
      updatedAt: nowIso(-3),
    },
    thr_frame_worker: {
      id: "thr_frame_worker",
      parentId: "thr_canvas_zoom",
      rootAncestorId: "main",
      depth: 2,
      forkRef: "seq:19067",
      title: "frame-physics-worker",
      goal: "Benchmark 60fps pan/zoom transform pipeline with 12 mounted HTML frames.",
      role: "worker",
      status: "ready_to_land",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "atlas",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      landSummary: "All 12 frames hold 60fps under wheel zoom; added transparent drag shield.",
      createdAt: nowIso(-35),
      updatedAt: nowIso(-2),
    },
    thr_parity_audit: {
      id: "thr_parity_audit",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:19058",
      title: "Provider parity audit",
      goal: "Verify MCP server, skill, and system-prompt parity across all provider adapters.",
      role: "worker",
      status: "landed",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "atlas",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/index.md"],
      landSummary: "Wired MCP + skills into Codex and Pi adapters; 412 tests passing.",
      createdAt: nowIso(-1520),
      updatedAt: nowIso(-1480),
      sealedAt: nowIso(-1480),
    },
    thr_qa_contrast: {
      id: "thr_qa_contrast",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:19068",
      title: "Contrast & token audit",
      goal: "Verify OKLCH contrast ratios across Mineral, Mist, Cobalt, Spruce, and Alabaster.",
      role: "worker",
      status: "landed",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "atlas",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      landSummary: "All 5 themes exceed 7.2:1 body contrast with zero raw hex overrides.",
      createdAt: nowIso(-28),
      updatedAt: nowIso(-21),
      sealedAt: nowIso(-21),
    },
    thr_qa_scroll: {
      id: "thr_qa_scroll",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:19068",
      title: "Virtualizer 5k-row bench",
      goal: "Benchmark prefix-sum virtualizer and ResizeObserver cache at 5,000 entries.",
      role: "worker",
      status: "landed",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "atlas",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      landSummary: "Held 60fps scroll and <9ms input latency on 5,000 ledger rows.",
      createdAt: nowIso(-27.7),
      updatedAt: nowIso(-20),
      sealedAt: nowIso(-20),
    },
    thr_qa_a11y: {
      id: "thr_qa_a11y",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:19068",
      title: "Keyboard & focus audit",
      goal: "Check focus-visible rings, Escape layers, and ARIA roles across Workbench.",
      role: "worker",
      status: "landed",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "atlas",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      landSummary: "Verified Cmd+K, Cmd+F, and Tab trap order across all tabs.",
      createdAt: nowIso(-27.4),
      updatedAt: nowIso(-19),
      sealedAt: nowIso(-19),
    },
    thr_scrollbar_branch: {
      id: "thr_scrollbar_branch",
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: "seq:19072",
      title: "Transcript scrollbar ergonomics",
      goal: "Tune the subtle thin scrollbar and margin balance in narrow Workbench splits.",
      role: "supervisor",
      status: "active",
      interactive: true,
      cwd: "/workspace/pitchfork",
      host: "atlas",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/desktop.md"],
      createdAt: nowIso(-18),
      updatedAt: nowIso(-4),
    },
  };

  const threadEvents: Record<string, ThreadEvent[]> = {
    thr_canvas_zoom: [
      {
        seq: 1,
        ts: nowIso(-40),
        kind: "message",
        actor: "human",
        text: "Make sure Space-drag works cleanly even when the pointer begins inside an iframe screen.",
      },
      {
        seq: 2,
        ts: nowIso(-39),
        kind: "thinking",
        text: "When an iframe receives pointerdown, the parent viewport misses mousemove events unless we raise a transparent shield layer while Space is held or pan mode is active.",
      },
      {
        seq: 3,
        ts: nowIso(-38),
        kind: "tool_call",
        callId: "call_zoom_1",
        tool: "read_file",
        input: { path: "apps/desktop/src/tabs/DesignTab.tsx" },
      },
      {
        seq: 4,
        ts: nowIso(-38),
        kind: "tool_result",
        callId: "call_zoom_1",
        tool: "read_file",
        ok: true,
        summary: "Read 240 lines",
        output:
          "Viewport transform uses translate3d(x, y, 0) scale(z) with pointer-centered anchor.",
      },
      {
        seq: 5,
        ts: nowIso(-36),
        kind: "message",
        actor: "assistant",
        text: "Added a transparent pointer shield over every sandboxed iframe whenever `Space` is held, pan-dragging is active, or Pin comment mode (`C`) is toggled. Pointer-centered zoom clamps cleanly to `0.05×–2.0×`.",
      },
      {
        seq: 6,
        ts: nowIso(-35),
        kind: "thread_fork",
        childId: "thr_frame_worker",
        role: "worker",
        title: "frame-physics-worker",
        goal: "Benchmark 60fps pan/zoom transform pipeline with 12 mounted HTML frames.",
      },
    ],
    thr_scrollbar_branch: [
      {
        seq: 1,
        ts: nowIso(-17),
        kind: "message",
        actor: "human",
        text: "Compare 6px vs 8px thin scrollbar width and check margin balance across splits.",
      },
      {
        seq: 2,
        ts: nowIso(-16),
        kind: "message",
        actor: "assistant",
        text: "Restored the subtle native thin scrollbar with zero right-edge overlay chrome. Margins stay balanced in Full Main, Right 50/50, and Left 60/40 layouts.",
      },
    ],
  };

  let ledger: LedgerEntry[] = [
    {
      seq: 19056,
      id: "ent_19056",
      actor: "human",
      createdAt: nowIso(-1540),
      refs: [],
      kind: "message",
      role: "human",
      text: "Audit MCP server and skill parity across Antigravity, Codex, Pi, and OpenCode adapters.",
    },
    {
      seq: 19058,
      id: "ent_19058",
      actor: "main",
      createdAt: nowIso(-1520),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_parity_audit",
      title: "Provider parity audit",
      goal: "Verify MCP server, skill, and system-prompt parity across all provider adapters.",
      role: "worker",
      provider: "antigravity",
      model: "claude-opus-5-5-high",
      host: "atlas",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 19060,
      id: "ent_19060",
      actor: "main",
      createdAt: nowIso(-1480),
      refs: [],
      kind: "thread_land",
      threadId: "thr_parity_audit",
      summary: "Wired MCP servers and skills into Codex and Pi adapters; 412 unit tests pass.",
      landedBy: "main",
    },
    {
      seq: 19063,
      id: "ent_19063",
      actor: "human",
      createdAt: nowIso(-58),
      refs: [],
      kind: "message",
      role: "human",
      text: "Assemble the Pitchfork Desktop Workbench: tight 4–6px macOS chrome, calm thin transcript scrollbar, TipTap bubble-menu Pages, and Infinite Design Canvas.",
    },
    {
      seq: 19064,
      id: "ent_19064",
      actor: "main",
      createdAt: nowIso(-55),
      refs: [{ target: "ent_19063", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: "antigravity",
      model: "gemini-3-neon-high",
      text: 'Started the Desktop Workbench build against Pitchfork Desktop rules.\n\nDrafted the architecture spec and mounted three live viewport studies in Desktop Shell Studies:\n\n- **Unified 40px titlebar** with `Chat | Ledger` toggle and connected Workbench tabs\n- **Subtle thin transcript scrollbar** with full-width chat breathing room\n- **Shared Draft → Send review tray** uniting Page text selections and Design canvas pins\n\n```ts\nconst SCROLLBAR_WIDTH_PX = 8;\nconst MOTION_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";\n```',
    },
    {
      seq: 19065,
      id: "ent_19065",
      actor: "main",
      createdAt: nowIso(-52),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_canvas_zoom",
      title: "Canvas zoom physics",
      goal: "Verify pointer-centered wheel zoom and Space-drag over live design iframes.",
      role: "supervisor",
      provider: "antigravity",
      model: "gemini-3-neon-high",
      host: "atlas",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 19067,
      id: "ent_19067",
      actor: "main",
      createdAt: nowIso(-45),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_frame_worker",
      title: "frame-physics-worker",
      goal: "Benchmark 60fps pan/zoom transform pipeline with 12 mounted HTML frames.",
      role: "worker",
      provider: "antigravity",
      model: "gemini-3-neon-high",
      host: "atlas",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 19069,
      id: "ent_19069_quiet",
      actor: "system",
      createdAt: nowIso(-720),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "quiet",
      quiet: true,
      topicId: "top_atlas",
      text: "Daily check — Build passed, 4 new cards indexed, next check in 12h\n\nProduction build is green and 4 new cards were indexed cleanly. Next autonomous check runs in 12 hours unless a deploy check fails earlier.",
    },
    {
      seq: 19070,
      id: "ent_19070",
      actor: "main",
      createdAt: nowIso(-34),
      refs: [],
      kind: "approval",
      approvalId: "apr_skills_mcp",
      threadId: "main",
      source: "ask_human",
      status: "requested",
      summary:
        "Should legacy adapters without native skills load them via a lightweight MCP server or system-prompt injection?",
    },
    {
      seq: 19071,
      id: "ent_19071_quiet",
      actor: "system",
      createdAt: nowIso(-240),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "quiet",
      quiet: true,
      topicId: "top_workbench",
      text: "Internal monologue — Checked stalled workers and distilled two routing notes",
    },
    {
      seq: 19072,
      id: "ent_19072",
      actor: "main",
      createdAt: nowIso(-18),
      refs: [],
      kind: "thread_fork",
      threadId: "thr_scrollbar_branch",
      title: "Transcript scrollbar ergonomics",
      goal: "Tune the subtle thin scrollbar and margin balance in narrow Workbench splits.",
      role: "supervisor",
      provider: "antigravity",
      model: "gemini-3-neon-high",
      host: "atlas",
      cwd: "/workspace/pitchfork",
    },
    {
      seq: 19074,
      id: "ent_19074",
      actor: "main",
      createdAt: nowIso(-9),
      refs: [],
      kind: "wiki_commit",
      gitCommit: wikiCommit,
      paths: ["/projects/pitchfork/desktop.md"],
      proposalId: "prop_scrollbar_lane",
    },
    {
      seq: 19076,
      id: "ent_19076",
      actor: "human",
      createdAt: nowIso(-6),
      refs: [{ target: "ent_19064", relation: "replies_to" }],
      kind: "message",
      role: "human",
      quotedText:
        "Shared Draft → Send review tray uniting Page text selections and Design canvas pins",
      text: "Keep that shared review tray docked flush above the composer, and remind me to wire iOS APNs push badges later.",
    },
    {
      seq: 19077,
      id: "ent_19077",
      actor: "human",
      createdAt: nowIso(-4),
      refs: [],
      kind: "message",
      role: "human",
      text: "Also spin up a quick background check on scrollbar contrast in narrow 60/40 splits.",
    },
    {
      seq: 19079,
      id: "ent_19079",
      actor: "main",
      createdAt: nowIso(-2),
      refs: [{ target: "ent_19077", relation: "replies_to" }],
      kind: "message",
      role: "assistant",
      provider: "antigravity",
      model: "gemini-3-neon-high",
      text: "`frame-physics-worker` finished its 12-frame pan/zoom benchmark and is ready to land. Open **Desktop Workbench Spec** or **Desktop Shell Studies** in Library to leave draft review notes, or switch Main to **Ledger** to inspect the work tree.",
    },
    {
      seq: 19080,
      id: "ent_19080_notice_dismissed",
      actor: "monologue",
      createdAt: nowIso(-26),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "normal",
      topicId: "top_parity",
      text: "**Warning · Codex weekly pace at 2.1x**\n\nToken burn exceeded steady pace earlier today; quota check returned to normal.",
      monologueNotice: {
        noticeId: "mnt_demo_quota_dismissed",
        tier: 2,
        kind: "warning",
        severity: "warn",
        title: "Codex weekly pace at 2.1x",
        body: "Token burn exceeded steady pace earlier today; quota check returned to normal.",
        topicId: "top_parity",
        dedupeKey: "quota-pace-demo",
      },
    },
    {
      seq: 19081,
      id: "ent_19081_notice_t2",
      actor: "monologue",
      createdAt: nowIso(-11),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "normal",
      topicId: "top_atlas",
      text: "**Release cutoff tomorrow**\n\nZero of two release notes filled ahead of tomorrow's 8:00 PM cutoff.",
      monologueNotice: {
        noticeId: "mnt_demo_deadline_t2",
        tier: 2,
        kind: "deadline",
        severity: "warn",
        title: "Release cutoff tomorrow",
        body: "Zero of two release notes filled ahead of tomorrow's 8:00 PM cutoff.",
        topicId: "top_atlas",
        dedupeKey: "release-cutoff-demo",
        nextAction: "Draft the release-note nudge",
      },
    },
    {
      seq: 19082,
      id: "ent_19082_notice_t3",
      actor: "monologue",
      createdAt: nowIso(-1),
      refs: [],
      kind: "message",
      role: "assistant",
      visibility: "normal",
      topicId: "top_workbench",
      text: "**Halted · Loop halted: wiki-to-core**\n\nStopped after 2 failed review rounds: synthetic probe gaps remain. Resume once you decide how to proceed.",
      monologueNotice: {
        noticeId: "mnt_demo_halted_t3",
        tier: 3,
        kind: "loop_halted",
        severity: "urgent",
        title: "Loop halted: wiki-to-core",
        body: "Stopped after 2 failed review rounds: synthetic probe gaps remain. Resume once you decide how to proceed.",
        topicId: "top_workbench",
        loopKey: "wiki-to-core",
        dedupeKey: "loop-halted:wiki-to-core",
      },
    },
    {
      seq: 19083,
      id: "ent_19083_attention",
      actor: "assistant",
      createdAt: nowIso(-5),
      refs: [],
      kind: "attention",
      attentionId: "att_demo_approval",
      attentionKind: "approval",
      threadId: "main",
      status: "opened",
      urgent: true,
      summary: "Run build and visual lint gate?",
    },
  ];
  latestSeq = ledger.reduce((max, entry) => Math.max(max, entry.seq), 0);

  const ledgerTags: Record<number, LedgerTag> = {
    19056: {
      ledgerSeq: 19056,
      topicId: "top_parity",
      routing: "stay_main",
      confidence: 0.96,
      reason: "Provider MCP parity audit request",
      source: "decision",
      updatedAt: nowIso(-1539),
    },
    19063: {
      ledgerSeq: 19063,
      topicId: "top_workbench",
      routing: "stay_main",
      confidence: 0.97,
      reason: "Desktop Workbench architecture kickoff",
      source: "decision",
      updatedAt: nowIso(-57),
    },
    19076: {
      ledgerSeq: 19076,
      topicId: "top_workbench",
      routing: "stay_main",
      confidence: 0.91,
      reason: "Desktop Workbench follow-up",
      source: "decision",
      updatedAt: nowIso(-6),
    },
    19077: {
      ledgerSeq: 19077,
      topicId: "top_atlas",
      threadId: "thr_scrollbar_branch",
      routing: "auto_fork",
      confidence: 0.93,
      reason: "Independent scrollbar contrast audit forked while Main stayed clean",
      source: "decision",
      updatedAt: nowIso(-4),
    },
  };

  let approvals: ApprovalRecord[] = [
    {
      id: "apr_skills_mcp",
      threadId: "main",
      source: "ask_human",
      status: "pending",
      request: {
        question: "How should we close the provider skills parity gap?",
        detail:
          "A lightweight skills MCP server loads skills on demand without inflating every turn's prompt.",
        options: [
          "Ship a small skills MCP server",
          "Inject matched skills into system prompt",
          "Defer until v0.2",
        ],
      },
      createdAt: nowIso(-24),
    },
    {
      id: "apr_shell_bench",
      threadId: "thr_frame_worker",
      source: "provider",
      status: "pending",
      request: {
        tool: "run_command",
        command: "pnpm --dir apps/desktop build && verve lint http://127.0.0.1:4173",
        reason: "Run final visual lint gate after layout pass",
      },
      createdAt: nowIso(-5),
    },
  ];

  let demoAttention: AttentionItem[] = [
    {
      id: "att_demo_decision",
      kind: "decision",
      source: "ask_directive",
      threadKey: "main",
      threadId: null,
      segmentId: null,
      topicId: "top_parity",
      anchorEntryId: "ent_19056",
      anchorEntrySeq: 19056,
      title: "Drain GPUs for tonight's eval batch?",
      body: "Eval batch will take about 40 minutes on both GPUs. Training jobs stay paused.",
      options: [
        { id: "drain", label: "Drain GPUs" },
        { id: "wait", label: "Wait until morning" },
      ],
      action: null,
      secretMeta: null,
      blocking: false,
      urgent: false,
      dedupeKey: null,
      cooldownUntil: null,
      occurrenceCount: 1,
      status: "open",
      resolution: null,
      legacyRef: null,
      createdAt: nowIso(-24),
      updatedAt: nowIso(-24),
      resolvedAt: null,
    },
    {
      id: "att_demo_approval",
      kind: "approval",
      source: "ask_human",
      threadKey: "main",
      threadId: null,
      segmentId: null,
      topicId: null,
      anchorEntryId: "ent_19083_attention",
      anchorEntrySeq: 19083,
      title: "Run build and visual lint gate?",
      body: "pnpm --dir apps/desktop build && verve lint on the preview server.",
      options: null,
      action: null,
      secretMeta: null,
      blocking: true,
      urgent: true,
      dedupeKey: null,
      cooldownUntil: null,
      occurrenceCount: 1,
      status: "open",
      resolution: null,
      legacyRef: null,
      createdAt: nowIso(-5),
      updatedAt: nowIso(-5),
      resolvedAt: null,
    },
    {
      id: "att_demo_notice",
      kind: "notice",
      source: "monologue",
      threadKey: "main",
      threadId: null,
      segmentId: null,
      topicId: "top_workbench",
      anchorEntryId: null,
      anchorEntrySeq: null,
      title: "Monologue loop paused",
      body: "Nightly sweep finished early. Resume when you are ready.",
      options: null,
      action: { label: "Resume", kind: "resume_monologue", target: "monologue" },
      secretMeta: null,
      blocking: false,
      urgent: false,
      dedupeKey: "demo-monologue",
      cooldownUntil: null,
      occurrenceCount: 1,
      status: "open",
      resolution: null,
      legacyRef: null,
      createdAt: nowIso(-12),
      updatedAt: nowIso(-12),
      resolvedAt: null,
    },
    {
      id: "att_demo_secret",
      kind: "secret",
      source: "ask_human",
      threadKey: "main",
      threadId: null,
      segmentId: null,
      topicId: null,
      anchorEntryId: null,
      anchorEntrySeq: null,
      title: "Add STRIPE_API_KEY",
      body: "Saved directly to the vault. The value never enters chat.",
      options: null,
      action: null,
      secretMeta: { name: "STRIPE_API_KEY", injectThreads: false },
      blocking: false,
      urgent: false,
      dedupeKey: null,
      cooldownUntil: null,
      occurrenceCount: 1,
      status: "open",
      resolution: null,
      legacyRef: null,
      createdAt: nowIso(-3),
      updatedAt: nowIso(-3),
      resolvedAt: null,
    },
  ];

  let proposals: WikiProposalRecord[] = [
    {
      id: "prop_scrollbar_lane",
      threadId: "thr_scrollbar_branch",
      path: "/projects/pitchfork/desktop.md",
      action: "upsert",
      reason: "Document the subtle thin transcript scrollbar rule.",
      diffText:
        "@@ -8,4 +8,5 @@\n ## Rules\n - Avoid 3-column Slack rails; keep chat navigation calm and minimal.\n+- Use the subtle thin native transcript scrollbar with zero right-edge overlay chrome.\n - Support smooth Right/Left Workbench swapping with global layout icons.",
      status: "pending",
      createdAt: nowIso(-11),
    },
  ];

  let autoAdvance = true;

  const topics: Topic[] = [
    {
      id: "top_parity",
      title: "Local LLM",
      status: "active",
      priority: 2,
      ownershipMode: "pairing",
      delegationState: "waiting_on_you",
      summary: "Waiting on you before draining GPUs for tonight's eval batch.",
      nextAction: "Waiting on you",
      ledgerSeq: 19056,
      threadIds: ["thr_parity_audit"],
      pageIds: [],
      updatedAt: nowIso(-24),
    },
    {
      id: "top_workbench",
      title: "Pitchfork",
      status: "active",
      priority: 3,
      ownershipMode: "pairing",
      delegationState: "moving",
      summary: "Iterating on five-concept redesign.",
      nextAction: "Iterating on redesign",
      ledgerSeq: 19063,
      threadIds: [
        "thr_canvas_zoom",
        "thr_frame_worker",
        "thr_qa_contrast",
        "thr_qa_scroll",
        "thr_qa_a11y",
      ],
      pageIds: ["pg_desktop_spec"],
      designIds: ["dsn_workbench_v2"],
      unreadQuietCount: 1,
      updatedAt: nowIso(-3),
    },
    {
      id: "top_atlas",
      title: "Atlas Docs",
      status: "active",
      priority: 1,
      ownershipMode: "delegated",
      delegationState: "healthy",
      standingBar: "Run Atlas Docs daily updates and fix broken builds",
      checkIntervalMinutes: 360,
      lastReconciledAt: nowIso(-14),
      summary: "Daily card sync and build monitor.",
      nextAction: null,
      ledgerSeq: 19070,
      threadIds: ["thr_scrollbar_branch"],
      pageIds: ["pg_review_notes"],
      unreadQuietCount: 2,
      updatedAt: nowIso(-9),
    },
    {
      id: "top_pact",
      title: "Pact",
      status: "parked",
      priority: -1,
      ownershipMode: "pairing",
      summary: "Put aside",
      nextAction: "Put aside",
      ledgerSeq: null,
      threadIds: [],
      pageIds: [],
      updatedAt: nowIso(-1440),
    },
    {
      id: "top_old_mobile",
      title: "Mobile Pairing v1",
      status: "done",
      priority: 0,
      ownershipMode: "pairing",
      summary: "Shipped QR pairing flow",
      nextAction: "Completed",
      ledgerSeq: null,
      threadIds: [],
      pageIds: [],
      updatedAt: nowIso(-4320),
    },
    {
      id: "top_old_feed",
      title: "Legacy Feed Cleanup",
      status: "dropped",
      priority: 0,
      ownershipMode: "pairing",
      summary: "Retired in favor of quiet updates",
      nextAction: "Archived",
      ledgerSeq: null,
      threadIds: [],
      pageIds: [],
      updatedAt: nowIso(-5760),
    },
  ];

  const demoSkills = [
    {
      slug: "swarm",
      title: "Swarm",
      summary: "Coordinate parallel worker agents on a shared task board",
      source: "global",
      path: "/skills/swarm/SKILL.md",
    },
    {
      slug: "design",
      title: "Design",
      summary: "Visual design audit, anti-slop checks, and pixel critique",
      source: "global",
      path: "/skills/design/SKILL.md",
    },
    {
      slug: "wiki-maintenance",
      title: "Wiki Maintenance",
      summary: "Propose, split, lint, and prune Wiki policy pages",
      source: "project",
      path: "/skills/wiki-maintenance/SKILL.md",
    },
  ];

  const demoWikiUsage: Record<
    string,
    {
      path: string;
      reads: number;
      mounts: number;
      hints: number;
      totalHits: number;
      lastUsedAt: string | null;
      lastKind: "read" | "mount" | "hint" | null;
    }
  > = {
    "/monologue/roster.md": {
      path: "/monologue/roster.md",
      reads: 18,
      mounts: 24,
      hints: 4,
      totalHits: 46,
      lastUsedAt: nowIso(-14),
      lastKind: "mount",
    },
    "/monologue/notes.md": {
      path: "/monologue/notes.md",
      reads: 12,
      mounts: 20,
      hints: 2,
      totalHits: 34,
      lastUsedAt: nowIso(-16),
      lastKind: "read",
    },
    "/root.md": {
      path: "/root.md",
      reads: 42,
      mounts: 18,
      hints: 7,
      totalHits: 67,
      lastUsedAt: nowIso(-4),
      lastKind: "read",
    },
    "/projects/pitchfork/desktop.md": {
      path: "/projects/pitchfork/desktop.md",
      reads: 29,
      mounts: 12,
      hints: 6,
      totalHits: 47,
      lastUsedAt: nowIso(-15),
      lastKind: "mount",
    },
  };

  let demoCullBatches = [
    {
      id: "cull_demo_1",
      status: "pending_review" as const,
      summary: "Weekly wiki cull — 2 suggested cleanups",
      createdAt: nowIso(-120),
      proposals: [
        {
          path: "/projects/ridge-quest/index.md",
          action: "delete" as const,
          reason: "Uninspected placeholder with 0 reads, 0 mounts, and 0 hints",
        },
        {
          path: "/skills/personal-search.md",
          action: "trim" as const,
          reason: "Duplicates native skill metadata; keep concise rules only",
        },
      ],
    },
  ];

  const pages: Record<string, PageDetail> = {
    pg_desktop_spec: {
      id: "pg_desktop_spec",
      relPath: "specs/desktop-workbench.md",
      title: "Desktop Workbench Spec",
      kind: "spec",
      status: "active",
      pinned: true,
      rev: "rev_91a2",
      createdAt: nowIso(-180),
      updatedAt: nowIso(-8),
      bodyPreview:
        "Tight 4–6px native macOS chrome, subtle thin transcript scrollbar, and connected Workbench tabs.",
      openCommentCount: 1,
      threadId: "main",
      body: `# Desktop Workbench Spec

Pitchfork Desktop pairs one continuous **Main** conversation with an extensible, connected-tab **Workbench**.

## Window Chrome & Geometry
- 38px unified overlay titlebar with zero app wordmark and zero inline keybind text.
- Tight 4–6px corner radii across inputs, tabs, cards, and popovers.
- Smooth \`cubic-bezier(0.22, 1, 0.36, 1)\` view transitions for Workbench open, close, and Right ⇄ Left swap.

## Scrolling & Navigation
Select any sentence in this document to trigger the **floating selection bubble bar** — there is no static top formatting toolbar. Type \`/\` on a blank line to insert headings, lists, task checklists, quotes, or code blocks.

## Shared Draft-to-Send Reviews
> Margin comments drafted on Pages and point/region pins dropped on the Design Canvas collect into one unified ochre review tray above the Main composer.

## Replay Eval Matrix

| Scenario | Routing Mode | Median Latency | Accuracy | Notes |
| --- | --- | --- | --- | --- |
| Mid-turn side question | Auto-fork | 142ms | 96.4% | Forks cleanly without stalling Main |
| Follow-up on active PR | Stay Main | 118ms | 98.1% | Keeps context anchored on trunk |
| Parked backlog idea | Capture queued | 131ms | 94.8% | Queues to Status without interruption |

- [x] Subtle thin transcript scrollbar (zero right-edge overlay chrome)
- [x] Five non-brown, non-shadcn OKLCH themes
- [ ] Land frame-physics-worker after visual QA`,
      comments: [
        {
          id: "pc_1",
          pageId: "pg_desktop_spec",
          body: "Confirm tooltip delay feels snappy on titlebar icons.",
          quote: "38px unified overlay titlebar",
          sectionHeading: "Window Chrome & Geometry",
          author: "reviewer",
          status: "open",
          state: "open",
          createdAt: nowIso(-14),
        },
      ],
    },
    pg_review_notes: {
      id: "pg_review_notes",
      relPath: "notes/scrollbar-ergonomics.md",
      title: "Scrollbar Ergonomics Audit",
      kind: "note",
      status: "active",
      pinned: false,
      rev: "rev_38c4",
      createdAt: nowIso(-65),
      updatedAt: nowIso(-12),
      bodyPreview: "Notes on subtle thin scrollbar width, contrast, and split-pane clearance.",
      openCommentCount: 0,
      threadId: "thr_scrollbar_branch",
      body: `# Scrollbar Ergonomics Audit

## Findings
1. Native thin scrollbars keep chat chrome minimal with zero floating rail or hover popovers.
2. Consistent padding stays balanced in both Full Main and split Workbench layouts.
3. Both mineral dark and mist light themes use the shared subtle translucent thumb token.`,
      comments: [],
    },
    pg_release_plan: {
      id: "pg_release_plan",
      relPath: "plans/desktop-v3-rollout.md",
      title: "Desktop Shell v3 Rollout Plan",
      kind: "plan",
      status: "active",
      pinned: true,
      rev: "rev_55b1",
      createdAt: nowIso(-110),
      updatedAt: nowIso(-20),
      bodyPreview:
        "Move navigation to bottom status bar, ship real New Tab page, Pages collection, and Immutable Ledger tree.",
      openCommentCount: 0,
      threadId: "main",
      body: `# Desktop Shell v3 Rollout Plan

## Milestones
- [x] Move top-level navigation to bottom-left status bar
- [x] Move server status popover and Settings gear to bottom-right
- [x] Replace static review rail with floating passage comments
- [ ] Complete Playwright visual verification`,
      comments: [],
    },
    pg_triage_research: {
      id: "pg_triage_research",
      relPath: "research/decision-model-eval.md",
      title: "Decision Model Latency Research",
      kind: "research",
      status: "active",
      pinned: false,
      rev: "rev_19f0",
      createdAt: nowIso(-240),
      updatedAt: nowIso(-45),
      bodyPreview:
        "Benchmarks comparing OpenCode, Jev, and OpenRouter endpoints for mid-turn routing.",
      openCommentCount: 0,
      threadId: "main",
      body: `# Decision Model Latency Research

| Provider | Endpoint | P50 Latency | Cost / 1k turns |
| --- | --- | --- | --- |
| OpenCode | Local / Hosted | 135ms | $0.08 |
| Jev | Local Router | 95ms | Local |
| OpenRouter | Cloud API | 240ms | $0.12 |`,
      comments: [],
    },
  };

  const pageRevisions: Record<string, PageRevision[]> = {
    pg_desktop_spec: [
      {
        sha: "91a2f04",
        message: "Restore thin transcript scrollbar and bubble-menu editor",
        createdAt: nowIso(-8),
      },
      {
        sha: "73c1b29",
        message: "Add 5-theme OKLCH palette specification",
        createdAt: nowIso(-64),
      },
      { sha: "42e8a10", message: "Initial Desktop Workbench spec", createdAt: nowIso(-180) },
    ],
    pg_review_notes: [
      { sha: "38c4d11", message: "Finalize popover leftward anchor rule", createdAt: nowIso(-12) },
    ],
  };

  const designs: Record<string, DesignDetail> = {
    dsn_workbench_v2: {
      id: "dsn_workbench_v2",
      title: "Desktop Shell Studies",
      status: "active",
      rev: "drev_04",
      updatedAt: nowIso(-6),
      rounds: [
        { round: 1, title: "Chrome & Scrollbar" },
        { round: 2, title: "Daylight & Split Polish" },
      ],
      screens: [
        {
          id: "scr-main",
          round: 1,
          title: "Main + Thin Scrollbar",
          caption: "Mineral Dusk · Full Main",
          viewport: { width: 420, height: 270, preset: "desktop" },
          version: 2,
          position: { x: 40, y: 40 },
          updatedAt: nowIso(-10),
        },
        {
          id: "scr-bench",
          round: 1,
          title: "Connected Tabs + Bubble Page",
          caption: "Workbench Right · 50/50",
          viewport: { width: 420, height: 270, preset: "desktop" },
          version: 2,
          position: { x: 500, y: 40 },
          updatedAt: nowIso(-8),
        },
        {
          id: "scr-light",
          round: 2,
          title: "Settings · 5-Theme Swatches",
          caption: "Mist-Chalk Daylight",
          viewport: { width: 420, height: 270, preset: "desktop" },
          version: 1,
          position: { x: 270, y: 360 },
          updatedAt: nowIso(-6),
        },
      ],
      openCommentCount: 1,
      draftCommentCount: 0,
      comments: [
        {
          id: "dc_1",
          designId: "dsn_workbench_v2",
          screenId: "scr-main",
          body: "Tick spacing looks crisp here — keep copper strictly for Needs You ticks.",
          pin: 1,
          state: "open",
          anchor: { x: 0.94, y: 0.48 },
          createdAt: nowIso(-9),
        },
      ],
    },
  };

  const wikiNodes: Record<string, { title: string; summary: string; raw: string }> = {
    "/monologue/roster.md": {
      title: "Monologue Roster",
      summary: "Standing playbook queue maintained by the periodic internal monologue.",
      raw: `---\ntitle: Monologue Roster\nsummary: Standing playbook queue maintained by the periodic internal monologue.\n---\n\n## Priorities\n- [P0 | every_wake | key:chief-of-staff] Check stalled/orphaned threads, failing automations, and daemon logs.\n- [P1 | 2h | key:wiki-distill | role:supervisor] Distill recent corrections into the Field Manual and trim stale wiki pages.\n\n## Queue\n- [P2 | 6h | key:project-health | role:supervisor] Verify delegated service uptime and open issues.\n- [P3 | daily | key:repo-scouting | role:worker | day_only] Scan active repositories for open PRs and read-only scouting.\n`,
    },
    "/monologue/notes.md": {
      title: "Monologue Notes",
      summary: "Short notes, cooldowns, and open questions carried between monologue runs.",
      raw: `---\ntitle: Monologue Notes\nsummary: Short notes, cooldowns, and open questions carried between monologue runs.\n---\n\n## Notes\n- Kept daytime cadence at 20m and night cadence at 2h.\n- Two delegated checks completed cleanly with zero escalations.\n\n## Cooldowns\n- Keep ambient questions and discoveries quiet during active typing and quiet hours.\n`,
    },
    "/root.md": {
      title: "Operating Root",
      summary: "Universal operating contract, wiki taxonomy, and verification rules.",
      raw: `---\ntitle: Operating Root\nsummary: Universal operating contract, wiki taxonomy, and verification rules.\napproval_policy: supervisor-auto\ninvolvement: check-in\n---\n# Pitchfork Operating Root\n\n## Rules\n- Write in clear, active Simple English.\n- Keep raw tool work inside child threads so Main stays thin and readable.\n- Only the owning supervisor verifies and lands child work.\n`,
    },
    "/projects/pitchfork/index.md": {
      title: "Pitchfork",
      summary: "Continuous trunk agent, autonomous workers, immutable ledger and Wiki.",
      raw: `---\ntitle: Pitchfork\nsummary: Continuous trunk agent, autonomous workers, immutable ledger and Wiki.\napproval_policy: supervisor-auto\ninvolvement: check-in\n---\n# Pitchfork\n\n## Rules\n- Use canonical terms everywhere: Main, Branch, Worker, Task, Topic.\n- Keep the human Inbox sacred as an attention queue.\n- Derive tree structure and worker status solely from Pitchfork history.\n`,
    },
    "/projects/pitchfork/desktop.md": {
      title: "Pitchfork Desktop & Mobile",
      summary: "Architecture, layout, and native macOS/iOS craft rules.",
      raw: `---\ntitle: Pitchfork Desktop & Mobile\nsummary: Architecture, layout, and native macOS/iOS craft rules.\napproval_policy: supervisor-auto\ninvolvement: check-in\n---\n# Pitchfork Desktop & Mobile\n\n## Rules\n- Keep chat clean and spacious with a subtle thin native scrollbar.\n- Use real connected desktop tabs in the Workbench with shared Draft-to-Send reviews.\n- Build Pages as a clean rich block editor with a floating selection bubble bar.\n- Open Settings as a full Workbench tab, never a popup menu.\n- Match tight native macOS geometry (4–6px radii) and a 24px bottom window status bar.\n`,
    },
    "/domains/design/index.md": {
      title: "Design Domain",
      summary: "Governing UI taste philosophy, evaluation tests and visual craft.",
      raw: `---\ntitle: Design Domain\nsummary: Governing UI taste philosophy, evaluation tests and visual craft.\napproval_policy: supervisor-auto\ninvolvement: check-in\n---\n# Design Domain\n\n## Rules\n- Stay conventional in mechanics and distinctive in voice.\n- Match density to usage frequency and protect operational clarity.\n- Verify taste in rendered pixels across light and dark modes.\n`,
    },
    "/domains/design/anti-slop.md": {
      title: "Anti-AI-Slop Catalog",
      summary: "Recurring AI UI clichés and hard bans for Pitchfork screens.",
      raw: `---\ntitle: Anti-AI-Slop Catalog\nsummary: Recurring AI UI clichés and hard bans for Pitchfork screens.\napproval_policy: supervisor-auto\ninvolvement: hands-off\n---\n# Anti-AI-Slop Catalog\n\n## Rules\n- Reject gradient billboard heroes, neon glows and floating glass cards.\n- Keep nav, forms and keyboard flow predictable.\n`,
    },
    "/domains/hosts.md": {
      title: "Hosts",
      summary: "Portable host rules plus machine inventory for the demo tree.",
      raw: `---\ntitle: Hosts\nsummary: Portable host rules plus machine inventory for the demo tree.\napproval_policy: supervisor-auto\ninvolvement: hands-off\n---\n# Hosts\n\n## Rules\n- Keep machine-specific facts on host pages, not in shared docs.\n`,
    },
    "/domains/hosts/node-a.md": {
      title: "Build Server",
      summary: "CI runners, build caches and nightly build output.",
      raw: `---\ntitle: Build Server\nsummary: CI runners, build caches and nightly build output.\napproval_policy: supervisor-auto\ninvolvement: hands-off\n---\n# Build Server\n\n## Rules\n- Keep CI runners and caches on this page.\n`,
    },
    "/domains/hosts/node-b.md": {
      title: "Home NAS",
      summary: "Backups, media library and file sync.",
      raw: `---\ntitle: Home NAS\nsummary: Backups, media library and file sync.\napproval_policy: supervisor-auto\ninvolvement: hands-off\n---\n# Home NAS\n\n## Rules\n- Backups and the media library live here.\n`,
    },
    "/projects/pitchfork/mobile.md": {
      title: "Pitchfork Mobile",
      summary: "Native SwiftUI iOS architecture and composer rules.",
      raw: `---\ntitle: Pitchfork Mobile\nsummary: Native SwiftUI iOS architecture and composer rules.\napproval_policy: supervisor-auto\ninvolvement: check-in\n---\n# Pitchfork Mobile\n\n## Rules\n- Thin SwiftUI shell over the same daemon contract as Desktop.\n`,
    },
    "/projects/demo-app/index.md": {
      title: "Demo App",
      summary: "Neutral single-page project fixture for the demo wiki tree.",
      raw: `---\ntitle: Demo App\nsummary: Neutral single-page project fixture for the demo wiki tree.\napproval_policy: supervisor-auto\ninvolvement: check-in\n---\n# Demo App\n\n## Rules\n- Single-page project fixture; never expands into a folder.\n`,
    },
  };

  let daemonSettings: Record<string, unknown> = {
    defaultProvider: "antigravity",
    defaultModel: "gemini-3-neon-high",
    workbenchDefaultSide: "right",
    triage: {
      enabled: true,
      mode: "tag_only",
      provider: "openrouter",
      endpoint: "https://openrouter.ai/api/v1/chat/completions",
      model: "openai/gpt-4.1-nano",
      apiKeyEnv: "OPENROUTER_API_KEY",
      minConfidence: 0.85,
    },
    providers: {
      antigravity: { enabled: true, defaultModel: "gemini-3-neon-high" },
      claude: { enabled: true, defaultModel: "claude-sonnet-4-5" },
      codex: { enabled: true, defaultModel: "gpt-5.4-high" },
      opencode: { enabled: true },
      pi: { enabled: false },
    },
    http: { host: "127.0.0.1", port: 4790, cors: true },
    extensions: {
      "push-notifications": {
        minSeverity: "info",
        quietStart: "22:00",
        quietEnd: "08:00",
        cooldownSec: 30,
        bell: true,
        webhookUrl: "",
        command: "",
      },
      monologue: {
        enabled: !(
          typeof window !== "undefined" &&
          new URLSearchParams(window.location.search).get("monologue") === "paused"
        ),
        dayIntervalMinutes: 20,
        nightIntervalMinutes: 120,
        dayStartHour: 8,
        dayEndHour: 22,
        quietHoursStart: "12:00",
        quietHoursEnd: "13:00",
        timezone: "",
        maxAmbientPerDay: 4,
        ambientCooldownMinutes: 45,
        maxConcurrentDispatches: 3,
        presentIdleMs: 30000,
        dailyTokenBudget: 0,
      },
    },
  };
  let daemonSettingsRaw = JSON.stringify(daemonSettings, null, 2);

  let demoMonologueLastRun: Record<string, unknown> = {
    id: "mrun_demo_01",
    trigger: "schedule",
    threadId: "thr_scrollbar_branch",
    status: "completed",
    fromSeq: 19063,
    toSeq: 19079,
    summary: "Checked 4 standing jobs; 1 project audit in flight.",
    createdAt: nowIso(-16),
    completedAt: nowIso(-14),
  };
  const demoDismissedNoticeIds = new Set<string>(["mnt_demo_quota_dismissed"]);
  const demoResumedNoticeIds = new Set<string>();
  let demoProactivePill: {
    id: string;
    kind: "question" | "discovery";
    label: string;
    prompt: string;
    topicId?: string;
    source?: string;
    status: "queued" | "surfaced" | "dismissed" | "acted" | "expired";
    createdAt: string;
    expiresAt: string;
    surfacedAt?: string;
  } | null = null;
  const demoMonologueJobs = [
    {
      jobKey: "chief-of-staff",
      loopKey: "chief-of-staff",
      loopRounds: 0,
      haltedAt: null as string | null,
      haltReason: null as string | null,
      haltNotifiedAt: null as string | null,
      lastDispatchedAt: nowIso(-16),
      lastCompletedAt: nowIso(-14),
      lastOutcome: "ok",
      consecutiveFailures: 0,
      activeThreadId: null,
      backoffUntil: null as string | null,
      lastSummary: "All active threads healthy; no orphaned worktrees.",
      updatedAt: nowIso(-14),
    },
    {
      jobKey: "wiki-distill",
      loopKey: "wiki-distill",
      loopRounds: 0,
      haltedAt: null as string | null,
      haltReason: null as string | null,
      haltNotifiedAt: null as string | null,
      lastDispatchedAt: nowIso(-58),
      lastCompletedAt: nowIso(-55),
      lastOutcome: "ok",
      consecutiveFailures: 0,
      activeThreadId: null,
      backoffUntil: null as string | null,
      lastSummary: "Trimmed two duplicate notes.",
      updatedAt: nowIso(-55),
    },
    {
      jobKey: "wiki-to-core",
      loopKey: "wiki-to-core",
      loopRounds: 2,
      haltedAt: nowIso(-28) as string | null,
      haltReason: "Codex review FAIL/HOLD: synthetic probe gaps remaining." as string | null,
      haltNotifiedAt: nowIso(-28) as string | null,
      lastDispatchedAt: nowIso(-42),
      lastCompletedAt: nowIso(-28),
      lastOutcome: "review_failed",
      consecutiveFailures: 2,
      activeThreadId: null,
      backoffUntil: nowIso(2) as string | null,
      lastSummary: "Codex review FAIL/HOLD: synthetic probe gaps remaining.",
      updatedAt: nowIso(-28),
    },
    {
      jobKey: "project-health",
      loopKey: "project-health",
      loopRounds: 0,
      haltedAt: null as string | null,
      haltReason: null as string | null,
      haltNotifiedAt: null as string | null,
      lastDispatchedAt: nowIso(-8),
      lastCompletedAt: null,
      lastOutcome: null,
      consecutiveFailures: 0,
      activeThreadId: "thr_frame_worker",
      backoffUntil: null as string | null,
      lastSummary: "Checking delegated build and open issues.",
      updatedAt: nowIso(-8),
    },
    {
      jobKey: "repo-scouting",
      loopKey: "repo-scouting",
      loopRounds: 0,
      haltedAt: null as string | null,
      haltReason: null as string | null,
      haltNotifiedAt: null as string | null,
      lastDispatchedAt: nowIso(-180),
      lastCompletedAt: nowIso(-175),
      lastOutcome: "ok",
      consecutiveFailures: 0,
      activeThreadId: null,
      backoffUntil: null as string | null,
      lastSummary: "Spotted 2 stale PRs awaiting review.",
      updatedAt: nowIso(-175),
    },
  ];
  const demoMonologueRosterJobs = [
    {
      key: "chief-of-staff",
      priority: "P0" as const,
      cadence: "every_wake",
      intervalMinutes: null,
      role: "supervisor" as const,
      paused: false,
      prompt: "Check stalled/orphaned threads, failing automations, and daemon logs.",
      rawLine:
        "- [P0 | every_wake | key:chief-of-staff] Check stalled/orphaned threads, failing automations, and daemon logs.",
    },
    {
      key: "wiki-distill",
      priority: "P1" as const,
      cadence: "2h",
      intervalMinutes: 120,
      role: "supervisor" as const,
      paused: false,
      prompt: "Distill recent corrections into the Field Manual and trim stale wiki pages.",
      rawLine:
        "- [P1 | 2h | key:wiki-distill | role:supervisor] Distill recent corrections into the Field Manual and trim stale wiki pages.",
    },
    {
      key: "wiki-to-core",
      priority: "P1" as const,
      cadence: "weekly",
      intervalMinutes: 10080,
      role: "supervisor" as const,
      paused: false,
      prompt: "Back-port universal rules from the personal wiki into Pitchfork core.",
      rawLine:
        "- [P1 | weekly | key:wiki-to-core | role:supervisor] Back-port universal rules from the personal wiki into Pitchfork core.",
    },
    {
      key: "project-health",
      priority: "P2" as const,
      cadence: "6h",
      intervalMinutes: 360,
      role: "supervisor" as const,
      paused: false,
      prompt: "Verify delegated service uptime and open issues.",
      rawLine:
        "- [P2 | 6h | key:project-health | role:supervisor] Verify delegated service uptime and open issues.",
    },
    {
      key: "repo-scouting",
      priority: "P3" as const,
      cadence: "daily",
      intervalMinutes: 1440,
      role: "worker" as const,
      paused: false,
      windowFilter: "day_only" as const,
      prompt: "Scan active repositories for open PRs and read-only scouting.",
      rawLine:
        "- [P3 | daily | key:repo-scouting | role:worker | day_only] Scan active repositories for open PRs and read-only scouting.",
    },
  ];
  const demoMonologueDueJobs = [demoMonologueRosterJobs[0]!, demoMonologueRosterJobs[3]!];
  const buildDemoMonologueStatus = () => {
    const exts = (daemonSettings.extensions as Record<string, Record<string, unknown>>) ?? {};
    const cfg = {
      enabled: true,
      dayIntervalMinutes: 20,
      nightIntervalMinutes: 120,
      dayStartHour: 8,
      dayEndHour: 22,
      quietHoursStart: "12:00",
      quietHoursEnd: "13:00",
      timezone: "",
      maxAmbientPerDay: 4,
      ambientCooldownMinutes: 45,
      maxConcurrentDispatches: 3,
      presentIdleMs: 30000,
      dailyTokenBudget: 0,
      ...(exts.monologue ?? {}),
    };
    const maxConcurrent =
      typeof cfg.maxConcurrentDispatches === "number" ? cfg.maxConcurrentDispatches : 3;
    const activeDispatches = 1;
    const surfacedToday = demoProactivePill ? 1 : 0;
    return {
      enabled: cfg.enabled !== false,
      running: false,
      activeThreadId: null,
      activeWindow: "day" as const,
      currentIntervalMinutes: Number(cfg.dayIntervalMinutes ?? 20),
      nextWakeAt: nowIso(12),
      dayIntervalMinutes: Number(cfg.dayIntervalMinutes ?? 20),
      nightIntervalMinutes: Number(cfg.nightIntervalMinutes ?? 120),
      dayStartHour: Number(cfg.dayStartHour ?? 8),
      dayEndHour: Number(cfg.dayEndHour ?? 22),
      timezone: String(cfg.timezone ?? ""),
      effectiveTimezone: String(cfg.timezone || "UTC"),
      maxAmbientPerDay: Number(cfg.maxAmbientPerDay ?? 4),
      ambientCooldownMinutes: Number(cfg.ambientCooldownMinutes ?? 45),
      ambientSurfacedToday: surfacedToday,
      maxConcurrentDispatches: maxConcurrent,
      activeDispatches,
      freeSlots: Math.max(0, maxConcurrent - activeDispatches),
      presentAndIdle: true,
      ambientEligible: demoProactivePill !== null,
      queuedPillCount: 0,
      jobs: demoMonologueJobs,
      rosterJobs: demoMonologueRosterJobs,
      dismissedNoticeIds: Array.from(demoDismissedNoticeIds),
      resumedNoticeIds: Array.from(demoResumedNoticeIds),
      haltedLoops: demoMonologueJobs
        .filter((j) => Boolean(j.haltedAt))
        .map((j) => ({
          loopKey: j.loopKey,
          jobKey: j.jobKey,
          loopRounds: j.loopRounds,
          haltedAt: j.haltedAt!,
          haltReason: j.haltReason ?? j.lastSummary,
          haltNotifiedAt: j.haltNotifiedAt,
          lastSummary: j.lastSummary,
        })),
      dueJobs: demoMonologueDueJobs,
      dueDelegatedProjects: [],
      awaitingSettle: [],
      lastRun: demoMonologueLastRun,
      recentRuns: [demoMonologueLastRun],
      recentNotRelevant: [],
      settings: cfg,
    };
  };

  const providers: ProviderStatus[] = [
    {
      id: "antigravity",
      enabled: true,
      capabilities: { steerMode: "native", reasoningLevels: ["low", "medium", "high"] },
      health: { status: "ok", version: "2.4.1", authenticated: true },
    },
    {
      id: "claude",
      enabled: true,
      capabilities: { steerMode: "native", reasoningLevels: ["low", "medium", "high"] },
      health: { status: "ok", version: "2.1.4", authenticated: true },
    },
    {
      id: "codex",
      enabled: true,
      latestVersion: "0.18.4",
      updateAvailable: true,
      capabilities: { steerMode: "queue", reasoningLevels: ["medium", "high"] },
      health: { status: "ok", version: "0.18.0", authenticated: true },
    },
    {
      id: "opencode",
      enabled: true,
      latestVersion: "0.9.8",
      updateAvailable: true,
      capabilities: { steerMode: "queue", reasoningLevels: ["medium", "high"] },
      health: {
        status: "needs_auth",
        version: "0.9.3",
        authenticated: false,
        message: "Run `opencode providers login` to configure a provider.",
      },
    },
    {
      id: "pi",
      enabled: false,
      capabilities: { steerMode: "native", reasoningLevels: ["low", "medium", "high"] },
      health: { status: "ok", version: "1.9.2", authenticated: true },
    },
  ];

  const catalogEntries: ProviderCatalogEntry[] = [
    {
      id: "claude",
      displayName: "Claude Code",
      kind: "native",
      description: "Anthropic's native coding agent CLI with tool streaming and resume.",
      binary: "claude",
      featured: true,
      source: "builtin",
      installed: true,
      enabled: true,
      installedVersion: "2.1.4",
      latestVersion: "2.1.4",
      updateAvailable: false,
      install: {
        kind: "npm",
        package: "@anthropic-ai/claude-code",
        automatable: true,
        displayCommand: "npm install -g @anthropic-ai/claude-code@latest",
        url: "https://docs.anthropic.com/en/docs/claude-code",
      },
      loginCommand: "claude login",
      agentPrompt:
        "Install Claude Code for Pitchfork and verify it with fk setup. Recommended command: `npm install -g @anthropic-ai/claude-code@latest`.",
    },
    {
      id: "codex",
      displayName: "Codex",
      kind: "native",
      description: "OpenAI's Codex CLI coding harness with approval modes and resume.",
      binary: "codex",
      featured: true,
      source: "builtin",
      installed: true,
      enabled: true,
      installedVersion: "0.18.0",
      latestVersion: "0.18.4",
      updateAvailable: true,
      install: {
        kind: "npm",
        package: "@openai/codex",
        automatable: true,
        displayCommand: "npm install -g @openai/codex@latest",
        url: "https://developers.openai.com/codex/cli",
      },
      loginCommand: "codex login",
      agentPrompt:
        "Install Codex for Pitchfork and verify it with fk setup. Recommended command: `npm install -g @openai/codex@latest`.",
    },
    {
      id: "antigravity",
      displayName: "Antigravity",
      kind: "native",
      description: "Google Antigravity coding CLI with multi-model reasoning.",
      binary: "agy",
      featured: true,
      source: "builtin",
      installed: true,
      enabled: true,
      installedVersion: "2.4.1",
      latestVersion: "2.4.1",
      updateAvailable: false,
      install: {
        kind: "manual",
        automatable: false,
        displayCommand: "Install Antigravity from https://antigravity.google",
        url: "https://antigravity.google",
      },
      loginCommand: "agy login",
      agentPrompt:
        "Install Antigravity for Pitchfork and verify it with fk setup. Official install docs: https://antigravity.google",
    },
    {
      id: "opencode",
      displayName: "OpenCode",
      kind: "native",
      description: "Open-source multi-provider coding CLI with flexible model routing.",
      binary: "opencode",
      featured: true,
      source: "builtin",
      installed: true,
      enabled: true,
      installedVersion: "0.9.3",
      latestVersion: "0.9.8",
      updateAvailable: true,
      install: {
        kind: "npm",
        package: "opencode-ai",
        automatable: true,
        displayCommand: "npm install -g opencode-ai@latest",
        url: "https://opencode.ai",
      },
      loginCommand: "opencode providers login",
      agentPrompt:
        "Install OpenCode for Pitchfork and verify it with fk setup. Recommended command: `npm install -g opencode-ai@latest`.",
    },
    {
      id: "gemini",
      displayName: "Gemini CLI",
      kind: "acp",
      description: "Google Gemini coding agent connected via the Agent Client Protocol.",
      binary: "gemini",
      featured: true,
      source: "registry",
      installed: false,
      enabled: false,
      latestVersion: "0.38.0",
      updateAvailable: false,
      license: "Apache-2.0",
      install: {
        kind: "npm",
        package: "@google/gemini-cli",
        automatable: true,
        displayCommand: "npm install -g @google/gemini-cli@latest",
        url: "https://github.com/google-gemini/gemini-cli",
      },
      loginCommand: "gemini --help",
      agentPrompt:
        "Install Gemini CLI for Pitchfork and verify it with fk setup. Recommended command: `npm install -g @google/gemini-cli@latest`.",
    },
    {
      id: "github-copilot-cli",
      displayName: "GitHub Copilot CLI",
      kind: "acp",
      description: "GitHub Copilot's autonomous CLI agent over ACP stdio.",
      binary: "copilot",
      featured: true,
      source: "registry",
      installed: false,
      enabled: false,
      latestVersion: "1.2.0",
      updateAvailable: false,
      license: "proprietary",
      install: {
        kind: "npm",
        package: "@github/copilot",
        automatable: true,
        displayCommand: "npm install -g @github/copilot@latest",
      },
      loginCommand: "copilot --help",
      agentPrompt:
        "Install GitHub Copilot CLI for Pitchfork and verify it with fk setup. Recommended command: `npm install -g @github/copilot@latest`.",
    },
    {
      id: "cursor",
      displayName: "Cursor Agent",
      kind: "acp",
      description: "Cursor CLI coding agent over Agent Client Protocol.",
      binary: "cursor-agent",
      featured: true,
      source: "registry",
      installed: false,
      enabled: false,
      latestVersion: "2.1.0",
      updateAvailable: false,
      license: "proprietary",
      install: {
        kind: "manual",
        automatable: false,
        displayCommand: "Install Cursor Agent from https://cursor.com/cli",
        url: "https://cursor.com/cli",
      },
      loginCommand: "cursor-agent --help",
      agentPrompt:
        "Install Cursor Agent for Pitchfork and verify it with fk setup. Official install docs: https://cursor.com/cli",
    },
    {
      id: "goose",
      displayName: "Goose",
      kind: "acp",
      description: "Open-source developer agent by Block with MCP and ACP support.",
      binary: "goose",
      featured: true,
      source: "registry",
      installed: false,
      enabled: false,
      latestVersion: "1.14.2",
      updateAvailable: false,
      license: "Apache-2.0",
      install: {
        kind: "manual",
        automatable: false,
        displayCommand: "Install Goose from https://block.github.io/goose",
        url: "https://block.github.io/goose",
      },
      loginCommand: "goose --help",
      agentPrompt:
        "Install Goose for Pitchfork and verify it with fk setup. Official install docs: https://block.github.io/goose",
    },
    {
      id: "auggie",
      displayName: "Auggie CLI",
      kind: "acp",
      description: "Augment Code's software agent with deep codebase context engine.",
      binary: "auggie",
      featured: false,
      source: "registry",
      installed: false,
      enabled: false,
      latestVersion: "1.3.1",
      updateAvailable: false,
      license: "proprietary",
      install: {
        kind: "npm",
        package: "@augmentcode/auggie",
        automatable: true,
        displayCommand: "npm install -g @augmentcode/auggie@latest",
        url: "https://www.augmentcode.com/",
      },
      loginCommand: "auggie --help",
      agentPrompt:
        "Install Auggie CLI for Pitchfork and verify it with fk setup. Recommended command: `npm install -g @augmentcode/auggie@latest`.",
    },
    {
      id: "qwen-code",
      displayName: "Qwen Code",
      kind: "acp",
      description: "Alibaba Qwen Code agent CLI via ACP.",
      binary: "qwen",
      featured: true,
      source: "registry",
      installed: false,
      enabled: false,
      latestVersion: "0.14.0",
      updateAvailable: false,
      license: "Apache-2.0",
      install: {
        kind: "npm",
        package: "@qwen-code/qwen-code",
        automatable: true,
        displayCommand: "npm install -g @qwen-code/qwen-code@latest",
      },
      loginCommand: "qwen --help",
      agentPrompt:
        "Install Qwen Code for Pitchfork and verify it with fk setup. Recommended command: `npm install -g @qwen-code/qwen-code@latest`.",
    },
    {
      id: "kimi-code",
      displayName: "Kimi Code",
      kind: "acp",
      description: "Moonshot AI Kimi coding CLI via uvx and ACP.",
      binary: "kimi",
      featured: false,
      source: "registry",
      installed: false,
      enabled: false,
      latestVersion: "0.9.0",
      updateAvailable: false,
      license: "MIT",
      install: {
        kind: "uvx",
        package: "kimi-cli",
        automatable: true,
        displayCommand: "uv tool install kimi-cli",
      },
      loginCommand: "kimi --help",
      agentPrompt:
        "Install Kimi Code for Pitchfork and verify it with fk setup. Recommended command: `uv tool install kimi-cli`.",
    },
    {
      id: "amp-acp",
      displayName: "Amp",
      kind: "acp",
      description: "ACP wrapper for Amp coding agent.",
      binary: "amp-acp",
      featured: false,
      source: "registry",
      installed: false,
      enabled: false,
      latestVersion: "0.15.0",
      updateAvailable: false,
      license: "Apache-2.0",
      install: {
        kind: "manual",
        automatable: false,
        displayCommand: "Download Amp ACP release from GitHub",
        url: "https://github.com/tao12345666333/amp-acp",
      },
      loginCommand: "amp-acp --help",
      agentPrompt:
        "Install Amp for Pitchfork and verify it with fk setup. Official install docs: https://github.com/tao12345666333/amp-acp",
    },
  ];

  const modelsByProvider: Record<string, ModelInfo[]> = {
    antigravity: [
      { id: "gemini-3-neon-low", label: "Gemini Neon (Low)", contextWindow: 1_000_000 },
      { id: "gemini-3-neon-medium", label: "Gemini Neon (Medium)", contextWindow: 1_000_000 },
      {
        id: "gemini-3-neon-high",
        label: "Gemini Neon (High)",
        contextWindow: 1_000_000,
        isDefault: true,
      },
      { id: "gemini-3-neon-xhigh", label: "Gemini Neon (XHigh)", contextWindow: 1_000_000 },
      { id: "gemini-3-helium-low", label: "Gemini Helium (Low)", contextWindow: 500_000 },
      { id: "gemini-3-helium-medium", label: "Gemini Helium (Medium)", contextWindow: 500_000 },
      { id: "gemini-3-helium-high", label: "Gemini Helium (High)", contextWindow: 500_000 },
    ],
    claude: [
      {
        id: "claude-sonnet-4-5",
        label: "Claude Sonnet 4.5",
        contextWindow: 200_000,
        isDefault: true,
      },
      { id: "claude-opus-4-5", label: "Claude Opus 4.5", contextWindow: 200_000 },
    ],
    codex: [
      { id: "gpt-5.4-high", label: "GPT-5.4 High", contextWindow: 400_000, isDefault: true },
      { id: "gpt-5.4-medium", label: "GPT-5.4 Medium", contextWindow: 400_000 },
    ],
    opencode: [
      { id: "opencode/gpt-5-nano", label: "GPT-5 Nano", contextWindow: 200_000, isDefault: true },
    ],
    pi: [{ id: "qwen4-35b-a3b", label: "Qwen 4 35B-A3B", contextWindow: 131_072, isDefault: true }],
  };

  let activeProvider = "antigravity";
  let activeModel = "gemini-3-neon-high";

  const extensions: ExtensionManifest[] = [
    {
      id: "ops-status-view",
      name: "Ops Status View",
      version: "1.0.0",
      description: "Declarative Tier-A status view with attention notices and service checks.",
      source: "user",
      loaded: true,
      enabled: true,
      approved: true,
      capabilities: ["attention:write", "settings:own"],
      approvedCapabilities: ["attention:write", "settings:own"],
      escalatedCapabilities: [],
      status: "loaded",
      hookHealth: {
        owner: "ops-status-view",
        failures: 5,
        consecutiveFailures: 5,
        tripped: true,
        lastError: "Hook timed out after 5000ms",
        lastHook: "turn.before_dispatch",
      },
      views: [
        {
          id: "status",
          title: "Ops Status",
          description: "Live service summary and latency checks.",
          kind: "kv",
        },
        {
          id: "checks",
          title: "Health Checks",
          description: "Recent daemon and worker checks.",
          kind: "table",
        },
      ],
      commands: [{ name: "ops-status", description: "Show ops status and raise a notice." }],
      tools: [],
      panels: [],
    },
    {
      id: "metrics-panel",
      name: "Metrics Panel",
      version: "1.0.0",
      description: "Tier-B sandboxed Web Panel displaying local throughput and queue metrics.",
      source: "user",
      loaded: true,
      enabled: true,
      approved: true,
      capabilities: ["ui:web-panel"],
      approvedCapabilities: ["ui:web-panel"],
      escalatedCapabilities: [],
      status: "loaded",
      views: [
        {
          id: "summary",
          title: "Metrics Summary",
          description: "Tier-A fallback metrics summary.",
          kind: "kv",
        },
      ],
      commands: [],
      tools: [],
      panels: [
        {
          id: "metrics",
          title: "Metrics",
          description: "Sandboxed local metrics panel.",
          asset: "panel.html",
          fallbackViewId: "summary",
        },
      ],
    },
    {
      id: "release-notes-bot",
      name: "Release Notes",
      version: "0.4.0",
      description:
        "Drafts changelog summaries after branch merges. Update requests new permissions.",
      source: "user",
      loaded: false,
      enabled: true,
      approved: false,
      capabilities: ["tools:mcp", "services:background", "network:outbound"],
      approvedCapabilities: ["tools:mcp"],
      escalatedCapabilities: ["services:background", "network:outbound"],
      status: "escalation",
      views: [],
      commands: [{ name: "release-notes", description: "Generate changelog draft" }],
      tools: [
        { name: "release_notes_draft", description: "Draft release notes", supervisorOnly: true },
      ],
      panels: [],
    },
    {
      id: "pages",
      name: "Pages",
      version: "1.0.0",
      description: "Git-backed Markdown pages with inline draft comments and revisions.",
      source: "builtin",
      loaded: true,
      enabled: true,
      approved: true,
      status: "loaded",
      views: [
        {
          id: "library",
          title: "Pages Library",
          description: "Browse all workspace pages",
          kind: "list",
        },
      ],
      commands: [{ name: "/pages", description: "Open Pages tab" }],
      tools: [
        { name: "pages_create", description: "Create a Markdown page" },
        { name: "pages_edit", description: "Edit an existing page with rev check" },
      ],
    },
    {
      id: "designs",
      name: "Design Canvas",
      version: "1.0.0",
      description: "Multi-screen infinite design canvas with point and region review pins.",
      views: [
        {
          id: "canvas",
          title: "Design Canvas",
          description: "Inspect HTML studies",
          kind: "canvas",
        },
      ],
      commands: [{ name: "/design", description: "Open Design Canvas" }],
      tools: [
        { name: "designs_list", description: "List active design studies" },
        { name: "designs_read", description: "Read screens and comments for a design" },
      ],
    },
    {
      id: "tasks",
      name: "Composer Queue",
      version: "0.2.0",
      description: "Per-owner composer send-next message queue with auto-advance.",
      views: [
        { id: "queue", title: "Input Queue", description: "Manage queued messages", kind: "list" },
      ],
      commands: [{ name: "/tasks", description: "Manage composer queue" }],
      tools: [],
    },
    {
      id: "topics",
      name: "Open Topics",
      version: "1.0.0",
      description: "Quiet ledger-anchored workstream chapters and filter lenses.",
      views: [{ id: "topics", title: "Topics", description: "Active workstreams", kind: "list" }],
      commands: [{ name: "/topics", description: "Filter by Project topic" }],
      tools: [{ name: "topics_list", description: "List workstream topics" }],
    },
  ];

  function buildInbox(): InboxSnapshot {
    const blocking = approvals.length;
    const review = proposals.length;
    return {
      approvals,
      proposals,
      items: [],
      canonicalItems: [
        ...approvals.map((a) => ({
          id: `inb_${a.id}`,
          sourceKind: a.source === "ask_human" ? "ask_human" : "approval",
          sourceId: a.id,
          ownerId: a.threadId,
          priority: 1,
          title:
            a.source === "ask_human"
              ? String(a.request.question ?? "Question waiting")
              : `Approve ${String(a.request.tool ?? "tool call")}`,
          body: String(a.request.detail ?? a.request.command ?? ""),
          payload: a.request,
          status: "open",
          createdAt: a.createdAt,
          updatedAt: a.createdAt,
        })),
        ...proposals.map((p) => ({
          id: `inb_${p.id}`,
          sourceKind: "wiki_proposal",
          sourceId: p.id,
          ownerId: p.threadId,
          priority: 2,
          title: `Wiki proposal · ${p.path}`,
          body: p.reason,
          payload: { path: p.path, diffText: p.diffText },
          status: "open",
          createdAt: p.createdAt,
          updatedAt: p.createdAt,
        })),
      ],
      summary: {
        blocking,
        decision: approvals.filter((a) => a.source === "ask_human").length,
        review,
        fyi: 0,
        total: blocking + review,
      },
      tasksSummary: {
        running: 0,
        queued: Object.values(demoQueues).reduce((sum, list) => sum + list.length, 0),
        needsYou: 0,
      },
    };
  }

  function wikiEntries(): WikiTreeEntry[] {
    return Object.entries(wikiNodes).map(([path, n]) => ({
      path,
      title: n.title,
      summary: n.summary,
      approvalPolicy: "supervisor-auto",
      involvement: fixture === "tour" ? "hands-off" : "check-in",
      hasVerification: fixture !== "tour" && path.startsWith("/projects/"),
    }));
  }

  function buildStatusBoard() {
    return deriveStatusBoard({
      approvals,
      proposals,
      inbox: buildInbox(),
      threads,
      topics,
      ledger,
      ledgerTags,
      settings: daemonSettings,
    });
  }

  function buildStatus() {
    return {
      latestSeq,
      wikiCommit,
      defaultProvider: activeProvider,
      activeMainSegment: {
        id: "seg_main_1",
        ownerId: "main",
        ordinal: 1,
        provider: activeProvider,
        model: activeModel,
        host: fixture === "tour" ? "local" : "atlas",
        cwd: fixture === "tour" ? "/workspace/northstar" : "/workspace/pitchfork",
        status: "active",
        startedAt: nowIso(-140),
      },
      activeThreads: Object.values(threads).filter(
        (t) => t.status !== "landed" && t.status !== "discarded",
      ),
      activeTurns: [],
      contextUsage: [
        { ownerId: "main", contextTokens: 68_400, maxTokens: 200_000 },
        { ownerId: "thr_canvas_zoom", contextTokens: 24_200, maxTokens: 200_000 },
      ],
      pendingApprovalsCount: approvals.length,
      pendingWikiProposalsCount: proposals.length,
      providers: providers.map((p) => ({ id: p.id, capabilities: p.capabilities })),
    };
  }

  const demoActiveTurns = new Set<string>();
  const demoQueues: Record<string, QueuedMessage[]> = {};
  const demoBlobs = new Map<string, { contentBase64: string; mimeType: string }>();
  let demoQueueSeq = 0;

  function replaceRecord<T>(target: Record<string, T>, next: Record<string, T>) {
    for (const key of Object.keys(target)) delete target[key];
    Object.assign(target, next);
  }

  function applyTourBeat(beat: TourScenario, empty = false) {
    for (const timer of simulationTimers) clearTimeout(timer);
    simulationTimers.clear();
    threadTimers.clear();
    demoActiveTurns.clear();
    activeTurnIds.clear();
    activeWorkerOwners.clear();
    for (const key of Object.keys(demoQueues)) delete demoQueues[key];
    demoBlobs.clear();

    const tour = buildTourDataset(nowIso, beat);
    latestSeq = empty ? 0 : tour.latestSeq;
    wikiCommit = tour.wikiCommit;
    replaceRecord(threads, empty ? {} : tour.threads);
    replaceRecord(threadEvents, empty ? {} : tour.threadEvents);
    ledger = empty ? [] : [...tour.ledger];
    for (const key of Object.keys(ledgerTags)) delete ledgerTags[Number(key)];
    if (!empty) Object.assign(ledgerTags, tour.ledgerTags);
    approvals = empty ? [] : [...tour.approvals];
    demoAttention = empty ? [] : [...tour.attention];
    proposals = empty ? [] : [...tour.proposals];
    demoCullBatches = [];
    topics.splice(0, topics.length, ...tour.topics);
    replaceRecord(pages, tour.pages);
    replaceRecord(designs, tour.designs);
    replaceRecord(wikiNodes, tour.wikiNodes);
    replaceRecord(demoWikiUsage, tour.wikiUsage);
    demoMonologueLastRun = tour.monologueLastRun;
    demoDismissedNoticeIds.clear();
    demoResumedNoticeIds.clear();
    demoProactivePill = null;
  }

  const tourControls: TourBackendControls = {
    setTourBeat: (beat) => applyTourBeat(beat, false),
    resetTourState: (beat, empty = false) => applyTourBeat(beat, empty),
    pushLedgerEntry(entry) {
      if (entry.seq > latestSeq) latestSeq = entry.seq;
      ledger = [...ledger, entry];
      emit({ type: "ledger_entry", entry });
    },
    upsertThread(thread, events) {
      threads[thread.id] = thread;
      if (events !== undefined) threadEvents[thread.id] = [...events];
      emit({ type: "thread_updated", thread });
    },
    appendThreadEvent(threadId, event) {
      const existing = threadEvents[threadId] ?? [];
      threadEvents[threadId] = [...existing, event];
      emit({ type: "thread_event", threadId, event });
    },
    setAttention(items) {
      const prevById = new Map(demoAttention.map((i) => [i.id, i]));
      demoAttention = [...items];
      const openItems = demoAttention.filter((i) => i.status === "open");
      const perTopic: Record<string, number> = {};
      for (const item of openItems) {
        if (item.topicId) perTopic[item.topicId] = (perTopic[item.topicId] ?? 0) + 1;
      }
      const counts = { total: openItems.length, perTopic };
      for (const item of items) {
        if (prevById.has(item.id)) emit({ type: "attention_updated", item, counts });
        else emit({ type: "attention_created", item, counts });
      }
      for (const [prevId, prevItem] of prevById) {
        if (!items.some((i) => i.id === prevId)) {
          emit({
            type: "attention_resolved",
            item: { ...prevItem, status: "acknowledged", resolvedAt: nowIso(0) },
            counts,
          });
        }
      }
    },
    setTopics(nextTopics) {
      topics.splice(0, topics.length, ...nextTopics);
    },
    getLatestSeq: () => latestSeq,
  };

  if (fixture === "tour") {
    applyTourBeat(options?.tourBeat ?? "tour-fork");
  } else if (fixture === "stress") {
    const stress = buildStressDataset(nowIso, wikiCommit);
    latestSeq = stress.latestSeq;
    for (const key of Object.keys(threads)) delete threads[key];
    Object.assign(threads, stress.threads);
    for (const key of Object.keys(threadEvents)) delete threadEvents[key];
    Object.assign(threadEvents, stress.threadEvents);
    ledger = [...stress.ledger];
    for (const key of Object.keys(ledgerTags)) delete ledgerTags[Number(key)];
    Object.assign(ledgerTags, stress.ledgerTags);
    approvals = [...stress.approvals];
    topics.splice(0, topics.length, ...stress.topics);
    for (const blob of stress.blobs) {
      demoBlobs.set(blob.hash, {
        contentBase64: blob.contentBase64,
        mimeType: blob.mimeType,
      });
    }
  }

  function emitDemoQueue(ownerId: string) {
    emit({ type: "queue_updated", ownerId, items: [...(demoQueues[ownerId] ?? [])] });
  }

  function enqueueDemoMessage(
    ownerId: string,
    text: string,
    opts?: {
      reasoningLevel?: string;
      attachmentBlobs?: string[];
      replyToEntryId?: string;
      quotedText?: string;
      topicId?: string;
    },
  ): QueuedMessage {
    demoQueueSeq += 1;
    const item: QueuedMessage = {
      id: `tsk_demo_${demoQueueSeq}`,
      text,
      createdAt: nowIso(0),
      ...(opts?.reasoningLevel ? { reasoningLevel: opts.reasoningLevel } : {}),
      ...(opts?.attachmentBlobs?.length ? { attachments: opts.attachmentBlobs } : {}),
      ...(opts?.replyToEntryId ? { replyToEntryId: opts.replyToEntryId } : {}),
      ...(opts?.quotedText ? { quotedText: opts.quotedText } : {}),
      ...(opts?.topicId ? { topicId: opts.topicId } : {}),
    };
    demoQueues[ownerId] = [...(demoQueues[ownerId] ?? []), item];
    emitDemoQueue(ownerId);
    emit({ type: "status_board_updated" });
    return item;
  }

  function dispatchDemoMessage(
    ownerId: string,
    text: string,
    opts?: {
      replyToEntryId?: string;
      quotedText?: string;
      attachmentBlobs?: string[];
      topicId?: string;
    },
  ) {
    if (ownerId === "main") {
      latestSeq += 1;
      const entry: LedgerEntry = {
        seq: latestSeq,
        id: `ent_${latestSeq}`,
        actor: "human",
        createdAt: nowIso(0),
        refs: opts?.replyToEntryId ? [{ target: opts.replyToEntryId, relation: "replies_to" }] : [],
        kind: "message",
        role: "human",
        text,
        ...(opts?.topicId ? { topicId: opts.topicId } : {}),
        ...(opts?.attachmentBlobs?.length ? { attachmentBlobs: opts.attachmentBlobs } : {}),
        ...(opts?.quotedText ? { quotedText: opts.quotedText } : {}),
      };
      ledger = [...ledger, entry];
      emit({ type: "ledger_entry", entry });
    } else {
      const list = threadEvents[ownerId] ?? [];
      const nextSeq = (list[list.length - 1]?.seq ?? 0) + 1;
      const ev: ThreadEvent = {
        seq: nextSeq,
        ts: nowIso(0),
        kind: "message",
        actor: "human",
        text,
      };
      threadEvents[ownerId] = [...list, ev];
      emit({ type: "thread_event", threadId: ownerId, event: ev });
    }
    simulateReply(ownerId, text);
  }

  type DemoReplyKind = "worker" | "wiki" | "page" | "design" | "review" | "general";

  function classifyDemoPrompt(prompt: string): DemoReplyKind {
    const text = prompt.toLowerCase();
    if (/\b(fork|worker|delegate|audit|benchmark|build)\b/.test(text)) return "worker";
    if (/\b(wiki|rule|remember|preference)\b/.test(text)) return "wiki";
    if (/\b(page|doc|spec)\b/.test(text)) return "page";
    if (/\b(design|prototype)\b/.test(text)) return "design";
    if (text.includes("review notes")) return "review";
    return "general";
  }

  function demoReply(kind: DemoReplyKind, workerTitle: string): string {
    switch (kind) {
      case "worker":
        return `Worker **${workerTitle}** finished the live checks and is ready to land. Open its tab to inspect the tool steps and ledger history.`;
      case "wiki":
        return "Created a live Tree Wiki proposal for **Desktop interface rules**. Open **Wiki** to inspect the diff, then approve or reject it in the review surface.";
      case "page":
        return 'Open the live Desktop Workbench Spec below. You can edit it, add review notes, and send them back to Main.\n::page{id="pg_desktop_spec" title="Desktop Workbench Spec"}';
      case "design":
        return 'Open the live Desktop Shell Studies board below. Select a screen to inspect comments and review pins.\n::design{id="dsn_workbench_v2" screen="scr-main" title="Desktop Shell Studies"}';
      case "review":
        return "Received your unified review batch. I queued the edits across Desktop Workbench Spec and Desktop Shell Studies and will update the screen revisions next.";
      case "general":
        return 'This is a live Pitchfork workspace. Open a Page or Design below, choose **Wiki** in the left rail for the proposal diff, or use **Cmd+K** for commands and **Cmd+F** to search. You can also ask me to fork a worker, remember a rule, or open a spec or prototype.\n::page{id="pg_desktop_spec" title="Desktop Workbench Spec"}\n::design{id="dsn_workbench_v2" screen="scr-main" title="Desktop Shell Studies"}';
    }
  }

  function appendThreadEvent(threadId: string, event: ThreadEvent) {
    const list = threadEvents[threadId] ?? [];
    threadEvents[threadId] = [...list, event];
    emit({ type: "thread_event", threadId, event });
  }

  function appendMainSummary(text: string) {
    latestSeq += 1;
    const entry: LedgerEntry = {
      seq: latestSeq,
      id: `ent_${latestSeq}`,
      actor: "main",
      createdAt: nowIso(0),
      refs: [],
      kind: "message",
      role: "assistant",
      text,
      provider: activeProvider,
      model: activeModel,
    };
    ledger = [...ledger, entry];
    emit({ type: "ledger_entry", entry });
  }

  function createSimulatedWorker(promptText: string) {
    const id = `thr_live_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const title = "Live worker audit";
    const goal = promptText.slice(0, 180);
    latestSeq += 1;
    const forkEntry: LedgerEntry = {
      seq: latestSeq,
      id: `ent_${latestSeq}`,
      actor: "main",
      createdAt: nowIso(0),
      refs: [],
      kind: "thread_fork",
      threadId: id,
      title,
      goal,
      role: "worker",
      provider: activeProvider,
      model: activeModel,
      host: "atlas",
      cwd: "/workspace/pitchfork",
    };
    const record: ThreadRecord = {
      id,
      parentId: "main",
      rootAncestorId: "main",
      depth: 1,
      forkRef: `seq:${latestSeq}`,
      title,
      goal,
      role: "worker",
      status: "active",
      interactive: false,
      cwd: "/workspace/pitchfork",
      host: "atlas",
      wikiCommit,
      wikiPaths: ["/projects/pitchfork/index.md"],
      createdAt: nowIso(0),
      updatedAt: nowIso(0),
    };
    threads[id] = record;
    threadEvents[id] = [
      {
        seq: 1,
        ts: nowIso(0),
        kind: "message",
        actor: "human",
        text: promptText,
      },
      {
        seq: 2,
        ts: nowIso(0),
        kind: "thread_fork",
        childId: id,
        role: "worker",
        title,
        goal,
      },
    ];
    ledger = [...ledger, forkEntry];
    emit({ type: "thread_updated", thread: record });
    emit({ type: "ledger_entry", entry: forkEntry });
    return record.id;
  }

  function simulateReply(
    ownerId: string,
    promptText: string,
    options: { forceWorker?: boolean; summarizeMain?: boolean } = {},
  ) {
    const kind = options.forceWorker ? "worker" : classifyDemoPrompt(promptText);
    const workerTitle = threads[ownerId]?.title || "Live worker audit";
    const summaryReply = demoReply(kind, workerTitle);
    const selfReply =
      options.forceWorker && ownerId !== "main"
        ? "Finished the live checks (read workspace guide, 12 related tests passed). Ready to land."
        : summaryReply;
    let createdWorkerId: string | null = null;
    if (ownerId === "main" && !options.forceWorker && kind === "worker") {
      createdWorkerId = createSimulatedWorker(promptText);
    }
    const targetWorkerId = options.forceWorker && ownerId !== "main" ? ownerId : createdWorkerId;
    const trackedIds = targetWorkerId ? [ownerId, targetWorkerId] : [ownerId];
    const isWorkerActive = () => !targetWorkerId || threads[targetWorkerId]?.status === "active";
    const turnId = nextTurnId++;
    activeTurnIds.set(ownerId, turnId);
    if (targetWorkerId) activeWorkerOwners.set(targetWorkerId, { ownerId, turnId });

    const step = (callback: () => void, delay: number) => {
      scheduleSimulation(
        () => {
          if (
            !demoActiveTurns.has(ownerId) ||
            activeTurnIds.get(ownerId) !== turnId ||
            !isWorkerActive()
          ) {
            return;
          }
          callback();
        },
        delay,
        trackedIds,
      );
    };

    demoActiveTurns.add(ownerId);
    emit({
      type: "turn_started",
      ownerId,
      provider: activeProvider,
      model: activeModel,
      startedAt: nowIso(0),
    });
    step(() => {
      emit({
        type: "thinking_delta",
        ownerId,
        text:
          kind === "worker"
            ? "Reading the workspace, then running focused checks..."
            : "Checking active threads, ledger state, and mounted workbench artifacts...",
      });
    }, 120);

    if (kind === "worker") {
      step(() => {
        const event: ServerEvent = {
          type: "tool_call",
          ownerId,
          callId: "live_read_file",
          tool: "read_file",
          input: { path: "/workspace/pitchfork/README.md" },
        };
        emit(event);
        if (targetWorkerId) {
          appendThreadEvent(targetWorkerId, {
            seq: (threadEvents[targetWorkerId]?.length ?? 0) + 1,
            ts: nowIso(0),
            kind: "tool_call",
            callId: "live_read_file",
            tool: "read_file",
            input: { path: "/workspace/pitchfork/README.md" },
          });
        }
      }, 240);
      step(() => {
        const event: ServerEvent = {
          type: "tool_result",
          ownerId,
          callId: "live_read_file",
          tool: "read_file",
          ok: true,
          summary: "Read workspace guide",
          output: "Workspace guide loaded.",
        };
        emit(event);
        if (targetWorkerId) {
          appendThreadEvent(targetWorkerId, {
            seq: (threadEvents[targetWorkerId]?.length ?? 0) + 1,
            ts: nowIso(0),
            kind: "tool_result",
            callId: "live_read_file",
            tool: "read_file",
            ok: true,
            summary: "Read workspace guide",
            output: "Workspace guide loaded.",
          });
        }
      }, 420);
      step(() => {
        const event: ServerEvent = {
          type: "tool_call",
          ownerId,
          callId: "live_run_tests",
          tool: "run_tests",
          input: { command: "pnpm test --related" },
        };
        emit(event);
        if (targetWorkerId) {
          appendThreadEvent(targetWorkerId, {
            seq: (threadEvents[targetWorkerId]?.length ?? 0) + 1,
            ts: nowIso(0),
            kind: "tool_call",
            callId: "live_run_tests",
            tool: "run_tests",
            input: { command: "pnpm test --related" },
          });
        }
      }, 660);
      step(() => {
        const event: ServerEvent = {
          type: "tool_result",
          ownerId,
          callId: "live_run_tests",
          tool: "run_tests",
          ok: true,
          summary: "12 related tests passed",
          output: "12 tests passed; no failures.",
        };
        emit(event);
        if (targetWorkerId) {
          appendThreadEvent(targetWorkerId, {
            seq: (threadEvents[targetWorkerId]?.length ?? 0) + 1,
            ts: nowIso(0),
            kind: "tool_result",
            callId: "live_run_tests",
            tool: "run_tests",
            ok: true,
            summary: "12 related tests passed",
            output: "12 tests passed; no failures.",
          });
        }
      }, 920);
    } else if (kind === "wiki") {
      step(() => {
        const proposal: WikiProposalRecord = {
          id: `prop_live_${Date.now().toString(36)}`,
          threadId: ownerId,
          path: "/projects/pitchfork/desktop.md",
          action: "upsert",
          reason: "Remember the live interface review preference.",
          diffText:
            "@@ -8,3 +8,4 @@\n ## Rules\n+## Live interface reviews\n+- Keep interactive demos backed by real application state.\n",
          status: "pending",
          createdAt: nowIso(0),
        };
        proposals = [proposal, ...proposals];
        emit({ type: "wiki_proposal_created", proposal });
        emit({ type: "inbox_updated" });
        emit({ type: "status_board_updated" });
      }, 280);
    }

    const streamAt = kind === "worker" ? 1120 : 320;
    step(() => {
      emit({
        type: "text_delta",
        ownerId,
        text: selfReply.slice(0, Math.ceil(selfReply.length / 2)),
      });
    }, streamAt);
    step(() => {
      emit({ type: "text_delta", ownerId, text: selfReply.slice(Math.ceil(selfReply.length / 2)) });
    }, streamAt + 180);

    const finishAt = kind === "worker" ? 1500 : 820;
    step(() => {
      demoActiveTurns.delete(ownerId);
      if (activeTurnIds.get(ownerId) === turnId) {
        activeTurnIds.delete(ownerId);
        clearWorkerOwnershipForTurn(ownerId, turnId);
      }
      if (targetWorkerId) {
        const owned = activeWorkerOwners.get(targetWorkerId);
        if (owned?.turnId === turnId) activeWorkerOwners.delete(targetWorkerId);
      }
      if (ownerId !== "main") {
        appendThreadEvent(ownerId, {
          seq: (threadEvents[ownerId]?.length ?? 0) + 1,
          ts: nowIso(0),
          kind: "message",
          actor: "assistant",
          text: selfReply,
        });
      }
      if (
        ownerId === "main" ||
        (options.summarizeMain === true && threads[ownerId]?.parentId === "main")
      ) {
        appendMainSummary(summaryReply);
      }
      if (targetWorkerId) {
        const current = threads[targetWorkerId];
        if (current && current.status === "active") {
          const ready: ThreadRecord = {
            ...current,
            status: "ready_to_land",
            landSummary: "Workspace audit passed; 12 related tests passed.",
            updatedAt: nowIso(0),
          };
          threads[targetWorkerId] = ready;
          emit({ type: "thread_updated", thread: ready });
          emit({ type: "status_board_updated" });
        }
      }
      emit({ type: "turn_finished", ownerId, status: "completed" });
      if (autoAdvance && (demoQueues[ownerId]?.length ?? 0) > 0) {
        const next = demoQueues[ownerId]?.shift();
        if (!next) return;
        emitDemoQueue(ownerId);
        scheduleSimulation(
          () => {
            dispatchDemoMessage(ownerId, next.text, {
              ...(next.replyToEntryId ? { replyToEntryId: next.replyToEntryId } : {}),
              ...(next.quotedText ? { quotedText: next.quotedText } : {}),
              ...(next.topicId ? { topicId: next.topicId } : {}),
            });
          },
          25,
          [ownerId],
        );
      }
    }, finishAt);
  }

  const transport: Transport = {
    async request(req: RawRequest): Promise<RawResponse> {
      const url = new URL(req.url);
      const p = url.pathname;
      let body: Record<string, unknown> = {};
      if (typeof req.body === "string" && req.body) {
        try {
          body = JSON.parse(req.body) as Record<string, unknown>;
        } catch {
          body = {};
        }
      }

      if (p.startsWith("/ext/designs/screen/")) {
        const screenId = decodeURIComponent(p.split("/")[5] ?? "");
        const html = DEMO_DESIGN_HTML[screenId];
        return html
          ? { status: 200, contentType: "text/html; charset=utf-8", body: html }
          : json({ error: "Screen not found" }, 404);
      }

      if (p === "/health") {
        return json({
          ok: true,
          latestSeq,
          wikiCommit,
          activeThreads: Object.values(threads).filter((t) => t.status === "active").length,
          activeTurns: 0,
          providers: providers.map((pr) => pr.id),
          startedAt: nowIso(-240),
        });
      }

      if (p === "/api/v1/status") return json(buildStatus());

      if (p === "/api/v1/snapshot") {
        return json({
          status: buildStatus(),
          settings: daemonSettings,
          ledger: { entries: ledger, latestSeq },
          threads: Object.values(threads),
          approvals,
          proposals,
          wiki: { wikiCommit, entries: wikiEntries() },
          statusBoard: buildStatusBoard(),
          ledgerTags,
          queuedMessages: Object.fromEntries(
            Object.entries(demoQueues).map(([k, v]) => [k, [...v]]),
          ),
        });
      }

      if (p === "/api/v1/status-board") {
        return json(buildStatusBoard());
      }

      if (p === "/api/v1/topics" && req.method === "GET") {
        const enriched = topics.map((t) => {
          const messageCount = Object.values(ledgerTags).filter(
            (tag) => tag.topicId === t.id && !tag.undone,
          ).length;
          return { ...t, designIds: t.designIds ?? [], messageCount };
        });
        return json({ topics: enriched, monologueEnabled: buildDemoMonologueStatus().enabled });
      }

      if (p === "/api/v1/topics" && req.method === "POST") {
        const next: Topic = {
          id: `top_${Date.now().toString(36)}`,
          title: String(body.title ?? "New Project"),
          status: String(body.status ?? "active"),
          priority: typeof body.priority === "number" ? body.priority : 0,
          ownershipMode: body.ownershipMode === "delegated" ? "delegated" : "pairing",
          summary: String(body.summary ?? ""),
          standingBar: typeof body.standingBar === "string" ? body.standingBar : null,
          checkIntervalMinutes:
            typeof body.checkIntervalMinutes === "number" ? body.checkIntervalMinutes : 360,
          threadIds: [],
          pageIds: [],
          designIds: [],
          unreadQuietCount: 0,
          updatedAt: new Date().toISOString(),
        };
        topics.unshift(next);
        return json({ topic: next }, 201);
      }

      const quietReadMatch = /^\/api\/v1\/topics\/([^/]+)\/quiet-read$/.exec(p);
      if (quietReadMatch && req.method === "POST") {
        const tid = decodeURIComponent(quietReadMatch[1]!);
        const idx = topics.findIndex((t) => t.id === tid);
        if (idx >= 0) {
          topics[idx] = { ...topics[idx]!, unreadQuietCount: 0 };
          return json({ topic: topics[idx] });
        }
        return json({ error: `Unknown topic: ${tid}` }, 404);
      }

      const topicPatchMatch = /^\/api\/v1\/topics\/([^/]+)$/.exec(p);
      if (topicPatchMatch && req.method === "PATCH") {
        const tid = decodeURIComponent(topicPatchMatch[1]!);
        const idx = topics.findIndex((t) => t.id === tid);
        if (idx < 0) return json({ error: `Unknown topic: ${tid}` }, 404);
        const prev = topics[idx]!;
        const updated: Topic = {
          ...prev,
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(typeof body.status === "string" ? { status: body.status } : {}),
          ...(typeof body.priority === "number" ? { priority: body.priority } : {}),
          ...(body.ownershipMode === "delegated" || body.ownershipMode === "pairing"
            ? { ownershipMode: body.ownershipMode }
            : {}),
          ...(body.standingBar !== undefined
            ? { standingBar: body.standingBar as string | null }
            : {}),
          ...(body.checkIntervalMinutes !== undefined
            ? { checkIntervalMinutes: body.checkIntervalMinutes as number | null }
            : {}),
          ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
          updatedAt: new Date().toISOString(),
        };
        topics[idx] = updated;
        return json({
          topic: updated,
          monologueEnabled: buildDemoMonologueStatus().enabled,
        });
      }

      if (p === "/api/v1/skills") {
        return json({ skills: demoSkills, skillDirs: ["/skills"] });
      }

      if (p === "/api/v1/wiki/usage") {
        if (req.method === "POST") {
          const wp = String(body.path ?? "");
          const existing = demoWikiUsage[wp] ?? {
            path: wp,
            reads: 0,
            mounts: 0,
            hints: 0,
            totalHits: 0,
            lastUsedAt: null,
            lastKind: null,
          };
          const updated = {
            ...existing,
            reads: existing.reads + 1,
            totalHits: existing.totalHits + 1,
            lastUsedAt: new Date().toISOString(),
            lastKind: "read" as const,
          };
          demoWikiUsage[wp] = updated;
          return json({ ok: true, usage: updated });
        }
        const rows = Object.values(demoWikiUsage);
        return json({ count: rows.length, rows });
      }

      if (p === "/api/v1/wiki/cull") {
        if (req.method === "POST") {
          return json({
            batchId: "cull_demo_new",
            threadId: "thr_cull_demo",
            status: "forked",
            message: "Started cull audit",
          });
        }
        return json({ batches: demoCullBatches });
      }

      const demoCullAction = /^\/api\/v1\/wiki\/cull\/([^/]+)\/(apply|dismiss)$/.exec(p);
      if (demoCullAction && req.method === "POST") {
        const cid = decodeURIComponent(demoCullAction[1]!);
        const action = demoCullAction[2]!;
        const target = demoCullBatches.find((b) => b.id === cid);
        demoCullBatches = demoCullBatches.filter((b) => b.id !== cid);
        if (!target) return json({ error: "Not found" }, 404);
        return action === "apply"
          ? json({
              batch: { ...target, status: "approved" },
              deletedPaths: target.proposals
                .filter((x) => x.action === "delete")
                .map((x) => x.path),
              skippedPaths: [],
            })
          : json({ batch: { ...target, status: "rejected" } });
      }

      const topicHubMatch = /^\/api\/v1\/topics\/([^/]+)\/hub$/.exec(p);
      if (topicHubMatch && req.method === "GET") {
        const tid = decodeURIComponent(topicHubMatch[1]!);
        const target = topics.find((t) => t.id === tid);
        if (!target) return json({ error: `Unknown topic: ${tid}` }, 404);
        const tSet = new Set(target.threadIds);
        const pSet = new Set(target.pageIds);
        const dSet = new Set(target.designIds ?? []);
        const hubPages = Object.values(pages).filter((pg) => pSet.has(pg.id));
        const hubDesigns = Object.values(designs).filter((dg) => dSet.has(dg.id));
        const hubThreads = Object.values(threads).filter((th) => tSet.has(th.id));
        const hubMsgs = ledger.filter((e) => {
          const tag = ledgerTags[e.seq];
          return tag?.topicId === target.id && !tag.undone;
        });
        return json({
          topic: { ...target, designIds: target.designIds ?? [], messageCount: hubMsgs.length },
          pages: hubPages,
          designs: hubDesigns,
          threads: hubThreads,
          messages: hubMsgs.slice(-100),
          attachments: [],
        });
      }

      const topicAssetsMatch = /^\/api\/v1\/topics\/([^/]+)\/assets$/.exec(p);
      if (topicAssetsMatch && req.method === "POST") {
        const tid = decodeURIComponent(topicAssetsMatch[1]!);
        const idx = topics.findIndex((t) => t.id === tid);
        const target = idx >= 0 ? topics[idx] : undefined;
        if (!target) return json({ error: `Unknown topic: ${tid}` }, 404);
        const kind = body.kind as "page" | "design" | "thread";
        const assetId = String(body.assetId ?? "").trim();
        const action = body.action === "detach" ? "detach" : "attach";
        const key = kind === "page" ? "pageIds" : kind === "design" ? "designIds" : "threadIds";
        const prev = [...(target[key] ?? [])];
        const next =
          action === "detach"
            ? prev.filter((id) => id !== assetId)
            : Array.from(new Set([...prev, assetId]));
        const updated = { ...target, [key]: next, lastTouchedAt: nowIso(0), updatedAt: nowIso(0) };
        topics[idx] = updated;
        emit({ type: "extension_updated", extensionId: "topics" });
        emit({ type: "status_board_updated" });
        return json({ topic: updated });
      }

      const tagMatch = /^\/api\/v1\/ledger\/(\d+)\/tag$/.exec(p);
      if (tagMatch && req.method === "POST") {
        const seq = Number(tagMatch[1]);
        const prev = ledgerTags[seq];
        const nextTag: LedgerTag = {
          ledgerSeq: seq,
          topicId:
            body.topicId !== undefined ? (body.topicId as string | null) : (prev?.topicId ?? null),
          threadId: body.moveToMain ? null : (prev?.threadId ?? null),
          routing: body.moveToMain ? "stay_main" : (prev?.routing ?? "stay_main"),
          confidence: 1,
          reason: prev?.reason,
          source: "human",
          undone: typeof body.undone === "boolean" ? body.undone : (prev?.undone ?? false),
          updatedAt: nowIso(0),
        };
        ledgerTags[seq] = nextTag;
        emit({ type: "ledger_tagged", tag: nextTag });
        emit({ type: "status_board_updated" });
        return json({ ok: true, tag: nextTag });
      }

      if (p === "/api/v1/ledger") {
        return json({ entries: ledger, latestSeq });
      }

      const attentionCounts = () => {
        const openItems = demoAttention.filter((i) => i.status === "open");
        const perTopic: Record<string, number> = {};
        for (const item of openItems) {
          if (item.topicId) perTopic[item.topicId] = (perTopic[item.topicId] ?? 0) + 1;
        }
        return { total: openItems.length, perTopic };
      };

      if (p === "/api/v1/attention") {
        const statusFilter = url.searchParams.get("status") ?? "open";
        const topicId = url.searchParams.get("topic_id");
        const items =
          statusFilter === "all"
            ? demoAttention
            : statusFilter === "resolved"
              ? demoAttention.filter((i) => i.status !== "open")
              : demoAttention.filter((i) => i.status === "open");
        const counts = attentionCounts();
        return json({
          items: topicId ? items.filter((i) => i.topicId === topicId) : items,
          total: counts.total,
          perTopic: counts.perTopic,
        });
      }

      const demoAttMatch =
        /^\/api\/v1\/attention\/([^/]+)\/(answer|approve|ack|action|secret|cancel)$/.exec(p);
      if (demoAttMatch && req.method === "POST") {
        const id = decodeURIComponent(demoAttMatch[1] ?? "");
        const op = demoAttMatch[2] ?? "";
        const idx = demoAttention.findIndex((i) => i.id === id && i.status === "open");
        if (idx < 0) return json({ error: "attention item not found" }, 404);
        const target = demoAttention[idx]!;
        if (op === "answer" && target.kind !== "decision") {
          return json({ error: "answer is only valid for decision items" }, 409);
        }
        if (op === "approve" && target.kind !== "approval") {
          return json({ error: "approve is only valid for approval items" }, 409);
        }
        if (op === "secret" && target.kind !== "secret") {
          return json({ error: "secret is only valid for secret items" }, 409);
        }
        if (op === "action" && !target.action) {
          return json({ error: "item has no action" }, 409);
        }
        if (op === "ack" && !canAck(target)) {
          return json({ error: "cannot ack" }, 409);
        }
        if (op === "cancel" && target.kind === "approval") {
          return json({ error: "cannot cancel approval" }, 409);
        }
        if ((op === "secret" && typeof body.value !== "string") || (op === "secret" && !body.value))
          return json({ error: "value is required" }, 400);
        const statusMap: Record<string, AttentionItem["status"]> = {
          answer: "answered",
          approve: body.decision === "deny" ? "denied" : "approved",
          ack: "acknowledged",
          action: "acknowledged",
          secret: "fulfilled",
          cancel: "cancelled",
        };
        const cancelReason =
          op === "cancel" && typeof body.reason === "string" && body.reason.trim()
            ? body.reason.trim()
            : undefined;
        const resolved: AttentionItem = {
          ...target,
          status: statusMap[op] ?? "acknowledged",
          ...(op === "cancel"
            ? {
                resolution: {
                  actor: "human",
                  method: "cancel",
                  ...(cancelReason ? { reason: cancelReason } : {}),
                },
              }
            : {}),
          resolvedAt: nowIso(0),
          updatedAt: nowIso(0),
        };
        demoAttention = demoAttention.map((i) => (i.id === id ? resolved : i));
        const counts = attentionCounts();
        emit({ type: "attention_resolved", item: resolved, counts });
        if (fixture === "tour" && op === "answer" && id === TOUR_ATTENTION_DECISION_ID) {
          const pickedShip = body.optionId === "ship";
          appendMainSummary(
            pickedShip
              ? "Got it—shipping the Stripe webhook test fix to production now."
              : "Sounds good—holding the Stripe webhook test fix for Monday's release.",
          );
          const idxTopic = topics.findIndex((t) => t.id === "top_northstar");
          if (idxTopic >= 0 && topics[idxTopic]) {
            topics[idxTopic] = {
              ...topics[idxTopic]!,
              delegationState: "healthy",
              nextAction: pickedShip ? "Shipping now" : "Held for Monday",
              updatedAt: nowIso(0),
            };
          }
        }
        return json({ item: resolved, counts });
      }

      if (p === "/api/v1/status/dismiss") {
        const approvalId = typeof body.approvalId === "string" ? body.approvalId : undefined;
        const proposalId = typeof body.proposalId === "string" ? body.proposalId : undefined;
        const threadId = typeof body.threadId === "string" ? body.threadId : undefined;
        const taskId = typeof body.taskId === "string" ? body.taskId : undefined;
        const settled: string[] = [];
        if (approvalId) {
          approvals = approvals.filter((a) => a.id !== approvalId);
          settled.push(`approval:${approvalId}`);
        }
        if (proposalId) {
          proposals = proposals.filter((pr) => pr.id !== proposalId);
          settled.push(`proposal:${proposalId}`);
        }
        if (threadId && threads[threadId]) {
          threads[threadId] = { ...threads[threadId], status: "discarded" };
          settled.push(`thread:${threadId}`);
        }
        if (taskId) {
          for (const owner of Object.keys(demoQueues)) {
            demoQueues[owner] = (demoQueues[owner] ?? []).filter((m) => m.id !== taskId);
          }
          settled.push(`task:${taskId}`);
        }
        emit({ type: "inbox_updated" });
        emit({ type: "status_board_updated" });
        return json({ ok: true, settled });
      }

      if (p === "/api/v1/providers") return json({ providers });

      if (p === "/api/v1/providers/catalog" || p === "/api/v1/providers/registry") {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        const kind = url.searchParams.get("kind") ?? "all";
        const installedOnly = url.searchParams.get("installed") === "1";
        let list = catalogEntries;
        if (kind && kind !== "all") list = list.filter((e) => e.kind === kind);
        if (installedOnly) list = list.filter((e) => e.installed);
        if (q) {
          list = list.filter(
            (e) =>
              e.id.toLowerCase().includes(q) ||
              e.displayName.toLowerCase().includes(q) ||
              e.description.toLowerCase().includes(q),
          );
        }
        return json({
          providers: list,
          updatedAt: new Date().toISOString(),
          source: "live",
          updateCount: catalogEntries.filter((e) => e.updateAvailable).length,
          registryUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
        });
      }

      if (p === "/api/v1/providers/updates") {
        const updateRows = catalogEntries
          .filter((e) => e.installed)
          .map((e) => ({
            providerId: e.id,
            displayName: e.displayName,
            kind: e.kind,
            installedVersion: e.installedVersion ?? "unknown",
            latestVersion: e.latestVersion ?? e.installedVersion ?? "unknown",
            updateAvailable: e.updateAvailable,
            installMethod: e.install.kind,
            automatable: e.install.automatable,
            updateCommand: e.install.displayCommand,
            agentPrompt: e.agentPrompt,
            source: e.install.kind === "npm" ? "npm" : "acp-registry",
            checkedAt: new Date().toISOString(),
          }));
        const updates = updateRows.filter((u) => u.updateAvailable);
        return json({
          checkedAt: new Date().toISOString(),
          updateCount: updates.length,
          updates,
          providers: updateRows,
          fromCache: true,
          checking: false,
        });
      }

      if (
        req.method === "POST" &&
        p.startsWith("/api/v1/providers/") &&
        (p.endsWith("/install") || p.endsWith("/update"))
      ) {
        const parts = p.split("/");
        const pid = decodeURIComponent(parts[4] ?? "");
        const action = parts[5] === "update" ? "update" : "install";
        const entryIdx = catalogEntries.findIndex((e) => e.id === pid);
        if (entryIdx < 0) return json({ ok: false, message: `Unknown provider '${pid}'` }, 404);
        const cur = catalogEntries[entryIdx]!;
        if (!cur.install.automatable) {
          return json(
            {
              ok: false,
              providerId: pid,
              action,
              manualRequired: true,
              command: cur.install.displayCommand,
              agentPrompt: cur.agentPrompt,
              message: `${cur.displayName} requires manual installation.`,
            },
            422,
          );
        }
        const prevVer = cur.installedVersion;
        const nextVer = cur.latestVersion ?? prevVer ?? "1.0.0";
        catalogEntries[entryIdx] = {
          ...cur,
          installed: true,
          enabled: true,
          installedVersion: nextVer,
          updateAvailable: false,
        };
        const pIdx = providers.findIndex((pr) => pr.id === pid);
        if (pIdx >= 0) {
          providers[pIdx] = {
            ...providers[pIdx]!,
            updateAvailable: false,
            latestVersion: nextVer,
            health: { ...providers[pIdx]!.health, version: nextVer },
          };
        }
        return json({
          ok: true,
          providerId: pid,
          action,
          command: cur.install.displayCommand,
          ...(prevVer ? { previousVersion: prevVer } : {}),
          currentVersion: nextVer,
          agentPrompt: cur.agentPrompt,
          message:
            action === "install"
              ? `${cur.displayName} installed (v${nextVer}).`
              : `${cur.displayName} updated (v${prevVer ?? "?"} → v${nextVer}).`,
        });
      }

      if (p.startsWith("/api/v1/providers/") && p.endsWith("/models")) {
        const pid = decodeURIComponent(p.split("/")[4] ?? "");
        return json({ models: modelsByProvider[pid] ?? [] });
      }

      if (p === "/api/v1/search") {
        const q = (url.searchParams.get("q") ?? "").toLowerCase();
        const hits = ledger
          .filter((e) => JSON.stringify(e).toLowerCase().includes(q))
          .slice(0, 30)
          .map((e, i) => ({
            docId: e.id,
            docKind: e.kind,
            entrySeq: e.seq,
            createdAt: e.createdAt,
            title:
              e.kind === "message"
                ? `${e.role === "human" ? "Human" : "Main"} · #${e.seq}`
                : `${e.kind} · #${e.seq}`,
            snippet:
              e.kind === "message"
                ? (() => {
                    const clean = e.text.replace(/\s+/g, " ").trim();
                    if (clean.length <= 140) return clean;
                    const slice = clean.slice(0, 140);
                    const cut = slice.lastIndexOf(" ");
                    return `${(cut > 90 ? slice.slice(0, cut) : slice).trimEnd()}…`;
                  })()
                : "summary" in e
                  ? String(e.summary)
                  : "title" in e
                    ? String(e.title)
                    : e.kind,
            rank: i + 1,
          }));
        return json({ hits });
      }

      if (p === "/api/v1/monologue/status") {
        return json(buildDemoMonologueStatus());
      }

      const demoResumeMatch = /^\/api\/v1\/monologue\/loops\/([^/]+)\/resume$/.exec(p);
      if (req.method === "POST" && demoResumeMatch) {
        const key = decodeURIComponent(demoResumeMatch[1]!);
        const target = demoMonologueJobs.find((j) => j.loopKey === key || j.jobKey === key);
        if (!target) {
          return json({ error: `Monologue loop not found: ${key}` }, 404);
        }
        target.loopRounds = 0;
        target.haltedAt = null;
        target.haltReason = null;
        target.haltNotifiedAt = null;
        target.consecutiveFailures = 0;
        target.backoffUntil = null;
        target.lastSummary = "Resumed by human.";
        target.updatedAt = nowIso(0);
        if (key === "wiki-to-core") {
          demoResumedNoticeIds.add("mnt_demo_halted_t3");
          demoDismissedNoticeIds.add("mnt_demo_halted_t3");
        }
        return json({ ok: true, loopKey: target.loopKey, clearedKeys: [target.jobKey] });
      }

      if (p === "/api/v1/monologue/notices") {
        return json({
          dismissedNoticeIds: Array.from(demoDismissedNoticeIds),
          resumedNoticeIds: Array.from(demoResumedNoticeIds),
        });
      }

      const demoNoticeDismissMatch = /^\/api\/v1\/monologue\/notices\/([^/]+)\/dismiss$/.exec(p);
      if (req.method === "POST" && demoNoticeDismissMatch) {
        const noticeId = decodeURIComponent(demoNoticeDismissMatch[1]!);
        demoDismissedNoticeIds.add(noticeId);
        return json({ ok: true, noticeId, dismissedAt: nowIso(0) });
      }

      if (p === "/api/v1/monologue/run") {
        const status = buildDemoMonologueStatus();
        if (!status.enabled) {
          return json({ ok: false, status: "skipped", reason: "monologue disabled" }, 409);
        }
        demoMonologueLastRun = {
          id: `mrun_demo_${Date.now()}`,
          trigger: "manual",
          threadId: "thr_scrollbar_branch",
          status: "completed",
          fromSeq: 19079,
          toSeq: 19079,
          summary:
            typeof body.reason === "string" && body.reason.trim()
              ? `Manual wake-up: ${body.reason.trim()}`
              : "Manual wake-up dispatched 1 check.",
          createdAt: nowIso(0),
          completedAt: nowIso(0),
        };
        return json({
          ok: true,
          status: "started",
          runId: String(demoMonologueLastRun.id),
          message: "Monologue wake-up started.",
        });
      }

      if (p === "/api/v1/client/activity") {
        return json({ ok: true });
      }

      if (p === "/api/v1/attention/presence") {
        return json({
          ok: true,
          attention: {
            ownerId: "main",
            appFocused: body.appFocused !== false,
            clientIdleMs: typeof body.clientIdleMs === "number" ? body.clientIdleMs : 0,
            presenceUpdatedAt: nowIso(0),
          },
          presentAndIdle: body.appFocused !== false,
          pill: demoProactivePill,
        });
      }

      if (p === "/api/v1/attention/proactive") {
        if (req.method === "POST") {
          const id = typeof body.id === "string" ? body.id.trim() : "";
          if (!demoProactivePill || demoProactivePill.id !== id) {
            return json({ error: `Proactive pill not found: ${id}` }, 404);
          }
          const rawAction = body.reason ?? body.action;
          const resolvedStatus =
            rawAction === "act" || rawAction === "acted" ? "acted" : "dismissed";
          const resolved = {
            ...demoProactivePill,
            status: resolvedStatus as "acted" | "dismissed",
          };
          demoProactivePill = null;
          return json({ ok: true, pill: resolved });
        }
        const status = buildDemoMonologueStatus();
        return json({
          pill: demoProactivePill,
          pills: demoProactivePill ? [demoProactivePill] : [],
          ambientEligible: demoProactivePill !== null,
          presentAndIdle: true,
          activeWindow: "day",
          status,
        });
      }

      if (p === "/api/v1/settings") {
        if (req.method === "PATCH") {
          const prevExts =
            (daemonSettings.extensions as Record<string, Record<string, unknown>> | undefined) ??
            {};
          const patchExts =
            (body.extensions as Record<string, Record<string, unknown>> | undefined) ?? undefined;
          const mergedExts = patchExts
            ? Object.fromEntries(
                Object.entries({ ...prevExts, ...patchExts }).map(([k, v]) => [
                  k,
                  { ...(prevExts[k] ?? {}), ...(v ?? {}) },
                ]),
              )
            : prevExts;
          daemonSettings = {
            ...daemonSettings,
            ...body,
            ...(patchExts ? { extensions: mergedExts } : {}),
          };
          daemonSettingsRaw = JSON.stringify(daemonSettings, null, 2);
          return json({ settings: daemonSettings });
        }
        return json({ settings: daemonSettings, filePath: "~/.config/pitchfork/settings.json" });
      }

      if (p === "/api/v1/settings/raw") {
        if (req.method === "PUT") {
          const nextRaw = String(body.raw ?? "");
          try {
            const parsed = JSON.parse(nextRaw) as Record<string, unknown>;
            daemonSettings = parsed;
            daemonSettingsRaw = nextRaw;
            return json({ ok: true, raw: daemonSettingsRaw, settings: daemonSettings });
          } catch (err) {
            return json(
              {
                error: "Invalid JSON",
                issues: [
                  {
                    path: "settings.json",
                    message: err instanceof Error ? err.message : "Invalid JSON",
                  },
                ],
              },
              400,
            );
          }
        }
        return json({
          raw: daemonSettingsRaw,
          filePath: "~/.config/pitchfork/settings.json",
          settings: daemonSettings,
        });
      }

      if (p === "/api/v1/triage/test" && req.method === "POST") {
        const endpoint = String(body.endpoint ?? "").trim();
        const model = String(body.model ?? "decision").trim();
        if (!endpoint) {
          return json({ ok: false, error: "Endpoint URL is required" }, 400);
        }
        return json({
          ok: true,
          latencyMs: 38,
          model,
          message: `Connected to ${model || "decision"} endpoint`,
        });
      }

      if (p === "/api/v1/extensions") {
        return json({ extensions, registryOk: true });
      }

      if (p === "/api/v1/extensions/reload" && req.method === "POST") {
        emit({ type: "extension_updated", extensionId: "*" });
        return json({
          loaded: extensions.filter((e) => e.source === "user" && e.loaded).map((e) => e.id),
          unloaded: [],
          skipped: [],
          errors: [],
        });
      }

      const extEnableMatch = /^\/api\/v1\/extensions\/([^/]+)\/enable$/.exec(p);
      if (extEnableMatch && req.method === "POST") {
        const extId = decodeURIComponent(extEnableMatch[1]!);
        const idx = extensions.findIndex((e) => e.id === extId);
        if (idx < 0) return json({ error: `Extension not found: ${extId}` }, 404);
        const target = extensions[idx]!;
        if (target.approved === false || (target.escalatedCapabilities?.length ?? 0) > 0) {
          extensions[idx] = { ...target, enabled: true };
          emit({ type: "extension_updated", extensionId: extId });
          return json(
            {
              ok: false,
              id: extId,
              enabled: true,
              approved: false,
              loaded: false,
              reason: "unapproved",
            },
            409,
          );
        }
        extensions[idx] = { ...target, enabled: true, loaded: true, status: "loaded" };
        emit({ type: "extension_updated", extensionId: extId });
        return json({ ok: true, id: extId, enabled: true, approved: true, loaded: true });
      }

      const extDisableMatch = /^\/api\/v1\/extensions\/([^/]+)\/disable$/.exec(p);
      if (extDisableMatch && req.method === "POST") {
        const extId = decodeURIComponent(extDisableMatch[1]!);
        const idx = extensions.findIndex((e) => e.id === extId);
        if (idx < 0) return json({ error: `Extension not found: ${extId}` }, 404);
        const target = extensions[idx]!;
        extensions[idx] = { ...target, enabled: false, loaded: false, status: "disabled" };
        emit({ type: "extension_updated", extensionId: extId });
        return json({
          ok: true,
          id: extId,
          enabled: false,
          approved: target.approved === true,
          unloaded: true,
        });
      }

      const extApproveMatch = /^\/api\/v1\/extensions\/([^/]+)\/approve$/.exec(p);
      if (extApproveMatch && req.method === "POST") {
        const extId = decodeURIComponent(extApproveMatch[1]!);
        const idx = extensions.findIndex((e) => e.id === extId);
        if (idx < 0) return json({ error: `Extension not found: ${extId}` }, 404);
        const target = extensions[idx]!;
        const caps = Array.isArray(body.capabilities)
          ? (body.capabilities as string[])
          : (target.capabilities ?? []);
        extensions[idx] = {
          ...target,
          enabled: true,
          approved: true,
          loaded: true,
          approvedCapabilities: caps,
          escalatedCapabilities: [],
          status: "loaded",
        };
        emit({ type: "extension_updated", extensionId: extId });
        return json({
          ok: true,
          id: extId,
          enabled: true,
          approved: true,
          approvedCapabilities: caps,
          escalatedCapabilities: [],
          loaded: true,
        });
      }

      const extCmdMatch = /^\/api\/v1\/ext\/([^/]+)\/commands\/([^/]+)$/.exec(p);
      if (extCmdMatch && req.method === "POST") {
        const extId = decodeURIComponent(extCmdMatch[1]!);
        const cmdName = decodeURIComponent(extCmdMatch[2]!);
        const target = extensions.find((e) => e.id === extId);
        const firstView = target?.views?.[0];
        return json({
          ok: true,
          output: `Ran ${extId}:/${cmdName.replace(/^\/+/, "")} (healthy)`,
          ...(firstView ? { openView: { extensionId: extId, viewId: firstView.id } } : {}),
        });
      }

      const extPanelMatch = /^\/api\/v1\/extensions\/([^/]+)\/panels\/([^/]+)$/.exec(p);
      if (extPanelMatch && req.method === "GET") {
        const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Metrics</title>
<style>
  body { margin: 0; padding: 20px; background: var(--orbit-bg, #111); color: var(--orbit-text, #eee); font-family: system-ui, -apple-system, sans-serif; }
  .head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 4px; }
  h1 { font-size: 14px; font-weight: 600; margin: 0; }
  .bridge { font-size: 11px; color: var(--orbit-muted, #999); font-variant-numeric: tabular-nums; }
  p { font-size: 12px; color: var(--orbit-muted, #999); margin: 0 0 16px; }
  .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-bottom: 16px; }
  .stat { border: 1px solid var(--orbit-border, #2e2e2e); background: var(--orbit-surface, #1a1a1a); border-radius: 8px; padding: 12px; }
  .label { font-size: 11px; color: var(--orbit-muted, #999); }
  .val { font-size: 20px; font-weight: 600; margin-top: 4px; font-variant-numeric: tabular-nums; }
  table { border-collapse: collapse; width: 100%; border: 1px solid var(--orbit-border, #2e2e2e); border-radius: 8px; overflow: hidden; }
  th, td { border-bottom: 1px solid var(--orbit-border, #2e2e2e); padding: 9px 12px; text-align: left; font-size: 12px; }
  th { color: var(--orbit-muted, #999); font-weight: 500; background: var(--orbit-surface, #1a1a1a); }
  tr:last-child td { border-bottom: 0; }
  th:last-child, td:last-child { text-align: right; }
  td:last-child { font-variant-numeric: tabular-nums; }
  .actions { display: flex; gap: 8px; margin-top: 14px; }
  button { font: inherit; font-size: 11.5px; padding: 5px 10px; border-radius: 6px; border: 1px solid var(--orbit-border, #2e2e2e); background: var(--orbit-surface, #1a1a1a); color: var(--orbit-text, #eee); cursor: pointer; }
</style>
</head>
<body>
  <div class="head">
    <h1>Local Daemon Metrics</h1>
    <span class="bridge" id="bridge-status">Connecting…</span>
  </div>
  <p>Live metrics rendered inside a sandboxed panel with no outbound network access.</p>
  <div class="grid">
    <div class="stat"><div class="label">Loaded Extensions</div><div class="val" id="m-ext">6</div></div>
    <div class="stat"><div class="label">Median Latency</div><div class="val" id="m-lat">4ms</div></div>
    <div class="stat"><div class="label">Queue Depth</div><div class="val" id="m-queue">2</div></div>
  </div>
  <table>
    <thead><tr><th>Metric</th><th>Window</th><th>Value</th></tr></thead>
    <tbody id="rows">
      <tr><td>Turn dispatch overhead</td><td>15m p50</td><td>18ms</td></tr>
      <tr><td>Wiki hint lookup</td><td>15m p95</td><td>94ms</td></tr>
      <tr><td>Sandbox CSP violations</td><td>24h</td><td>0</td></tr>
    </tbody>
  </table>
  <div class="actions">
    <button type="button" id="btn-refresh">Refresh metrics</button>
  </div>
  <script>
    (function () {
      var statusEl = document.getElementById('bridge-status');
      var latEl = document.getElementById('m-lat');
      var pf = window.pitchfork;
      if (!pf) { statusEl.textContent = 'Offline'; return; }
      function sync() {
        pf.view.get('summary').then(function (v) {
          var row = v && Array.isArray(v.entries) ? v.entries.find(function (e) { return e.key === 'median latency'; }) : null;
          if (row && row.value) latEl.textContent = row.value;
          statusEl.textContent = 'Synced';
        }).catch(function () { statusEl.textContent = 'Sync unavailable'; });
      }
      pf.onEvent('theme', function () { statusEl.textContent = 'Synced'; });
      pf.onEvent('update', sync);
      document.getElementById('btn-refresh').addEventListener('click', sync);
      sync();
    })();
  </script>
</body>
</html>`;
        return {
          status: 200,
          body: html,
          contentType: "text/html; charset=utf-8",
        };
      }

      const extViewMatch = /^\/api\/v1\/ext\/([^/]+)\/views\/([^/]+)$/.exec(p);
      if (extViewMatch && req.method === "GET") {
        const extId = decodeURIComponent(extViewMatch[1]!);
        const viewId = decodeURIComponent(extViewMatch[2]!);
        if (extId === "ops-status-view" && viewId === "checks") {
          return json({
            kind: "table",
            title: "Health Checks",
            summary: "Latest checks reported by ops-status-view.",
            columns: ["Check", "Status", "Latency", "Updated"],
            rows: [
              ["Daemon HTTP", "Healthy", "4ms", "Just now"],
              ["Ledger store", "Healthy", "2ms", "1m ago"],
              ["Attention queue", "Healthy", "3ms", "1m ago"],
            ],
            globalActions: [{ id: "run_checks", label: "Re-run checks", style: "primary" }],
          });
        }
        return json({
          kind: "kv",
          title: extId === "metrics-panel" ? "Metrics Summary" : "Ops Status",
          summary: "Live declarative Tier-A status snapshot.",
          entries: [
            { key: "extension", value: extId },
            { key: "view", value: viewId },
            { key: "open notices", value: "0" },
            { key: "mode", value: "local" },
            { key: "median latency", value: "4ms" },
          ],
          globalActions: [
            {
              id: "configure_probe",
              label: "Configure",
              fields: [
                {
                  name: "region",
                  label: "Region",
                  kind: "select",
                  defaultValue: "local",
                  options: ["local", "us-east", "eu-west"],
                  allowCustom: true,
                  placeholder: "custom-region",
                },
              ],
            },
            {
              id: "reset_counters",
              label: "Reset",
              style: "danger",
              confirm: "Reset extension latency and error counters? This cannot be undone.",
            },
            { id: "refresh_notice", label: "Ping check" },
          ],
        });
      }

      const extActionMatch = /^\/api\/v1\/ext\/([^/]+)\/actions\/([^/]+)$/.exec(p);
      if (extActionMatch && req.method === "POST") {
        return json({
          ok: true,
          message: `Ran ${decodeURIComponent(extActionMatch[2]!)}`,
          refresh: true,
        });
      }

      if (p === "/api/v1/main/message") {
        if (fixture === "tour") {
          return json(
            { error: "Guided walkthrough is read-only. Click Play to run the simulation." },
            403,
          );
        }
        const text = String(body.text ?? "").trim();
        const replyToEntryId =
          typeof body.replyToEntryId === "string" && body.replyToEntryId.trim()
            ? body.replyToEntryId.trim()
            : undefined;
        const quotedText =
          typeof body.quotedText === "string" && body.quotedText.trim()
            ? body.quotedText.trim()
            : undefined;
        const reasoningLevel =
          typeof body.reasoningLevel === "string" ? body.reasoningLevel : undefined;
        const attachmentBlobs = Array.isArray(body.attachmentBlobs)
          ? (body.attachmentBlobs as string[])
          : undefined;
        const topicId =
          typeof body.topicId === "string" && body.topicId.trim() ? body.topicId.trim() : undefined;
        const mode = body.mode === "immediate" || body.mode === "queue" ? body.mode : undefined;
        const replyToAttentionId =
          typeof body.replyToAttentionId === "string" && body.replyToAttentionId.trim()
            ? body.replyToAttentionId.trim()
            : undefined;
        if (replyToAttentionId && mode !== "queue") {
          const idx = demoAttention.findIndex(
            (i) => i.id === replyToAttentionId && i.status === "open",
          );
          if (
            idx >= 0 &&
            (demoAttention[idx]!.kind === "decision" || demoAttention[idx]!.kind === "notice")
          ) {
            const resolved: AttentionItem = {
              ...demoAttention[idx]!,
              status: demoAttention[idx]!.kind === "decision" ? "answered" : "acknowledged",
              resolvedAt: nowIso(0),
              updatedAt: nowIso(0),
            };
            demoAttention = demoAttention.map((i) => (i.id === replyToAttentionId ? resolved : i));
            emit({
              type: "attention_resolved",
              item: resolved,
              counts: attentionCounts(),
            });
          }
        }
        if (mode === "queue" || demoActiveTurns.has("main") || (demoQueues.main?.length ?? 0) > 0) {
          const item = enqueueDemoMessage("main", text, {
            ...(reasoningLevel ? { reasoningLevel } : {}),
            ...(attachmentBlobs ? { attachmentBlobs } : {}),
            ...(replyToEntryId ? { replyToEntryId } : {}),
            ...(quotedText ? { quotedText } : {}),
            ...(topicId ? { topicId } : {}),
          });
          return json({ accepted: true, action: "queued", queued: true, item }, 202);
        }
        dispatchDemoMessage("main", text, {
          ...(attachmentBlobs ? { attachmentBlobs } : {}),
          ...(replyToEntryId ? { replyToEntryId } : {}),
          ...(quotedText ? { quotedText } : {}),
          ...(topicId ? { topicId } : {}),
        });
        return json({ accepted: true, action: "dispatched", seq: latestSeq }, 202);
      }

      if (p === "/api/v1/queue") {
        if (req.method === "GET") {
          const ownerId = url.searchParams.get("owner") || "main";
          return json({ ownerId, items: [...(demoQueues[ownerId] ?? [])] });
        }
        if (req.method === "POST") {
          const ownerId = String(body.ownerId ?? body.owner ?? "main") || "main";
          const text = String(body.text ?? "").trim();
          if (!text) return json({ error: "text is required" }, 400);
          const item = enqueueDemoMessage(ownerId, text, {
            ...(typeof body.reasoningLevel === "string"
              ? { reasoningLevel: body.reasoningLevel }
              : {}),
            ...(Array.isArray(body.attachmentBlobs)
              ? { attachmentBlobs: body.attachmentBlobs as string[] }
              : {}),
            ...(typeof body.replyToEntryId === "string"
              ? { replyToEntryId: body.replyToEntryId }
              : {}),
            ...(typeof body.quotedText === "string" ? { quotedText: body.quotedText } : {}),
            ...(typeof body.topicId === "string" && body.topicId.trim()
              ? { topicId: body.topicId.trim() }
              : {}),
          });
          return json({ item, items: [...(demoQueues[ownerId] ?? [])] });
        }
      }

      const demoQueueMatch = /^\/api\/v1\/queue\/([^/]+)$/.exec(p);
      if (demoQueueMatch && (req.method === "PATCH" || req.method === "DELETE")) {
        const id = decodeURIComponent(demoQueueMatch[1] ?? "");
        for (const [ownerId, list] of Object.entries(demoQueues)) {
          const idx = list.findIndex((q) => q.id === id);
          if (idx < 0) continue;
          if (req.method === "PATCH") {
            const text = String(body.text ?? "").trim();
            if (!text) return json({ error: "text is required" }, 400);
            const updated: QueuedMessage = { ...list[idx]!, text };
            list[idx] = updated;
            emitDemoQueue(ownerId);
            return json({ item: updated, items: [...list] });
          }
          list.splice(idx, 1);
          emitDemoQueue(ownerId);
          return json({ ok: true, items: [...list] });
        }
        return json({ error: `Queued message not found: ${id}` }, 404);
      }

      const demoQueueAction = /^\/api\/v1\/queue\/([^/]+)\/(move-up|send-now)$/.exec(p);
      if (demoQueueAction && req.method === "POST") {
        const id = decodeURIComponent(demoQueueAction[1] ?? "");
        const action = demoQueueAction[2];
        for (const [ownerId, list] of Object.entries(demoQueues)) {
          const idx = list.findIndex((q) => q.id === id);
          if (idx < 0) continue;
          if (action === "move-up") {
            if (idx > 0) {
              const [moved] = list.splice(idx, 1);
              list.splice(idx - 1, 0, moved!);
              emitDemoQueue(ownerId);
            }
            return json({ items: [...list] });
          }
          const [item] = list.splice(idx, 1);
          if (!demoActiveTurns.has(ownerId) && item) {
            emitDemoQueue(ownerId);
            dispatchDemoMessage(ownerId, item.text, {
              ...(item.replyToEntryId ? { replyToEntryId: item.replyToEntryId } : {}),
              ...(item.quotedText ? { quotedText: item.quotedText } : {}),
              ...(item.topicId ? { topicId: item.topicId } : {}),
            });
            return json({ dispatched: true, items: [...list] });
          }
          if (item) list.unshift(item);
          emitDemoQueue(ownerId);
          return json({ dispatched: false, items: [...list] });
        }
        return json({ error: `Queued message not found: ${id}` }, 404);
      }

      if (
        p === "/api/v1/main/switch" ||
        (p.startsWith("/api/v1/threads/") && p.endsWith("/switch"))
      ) {
        activeProvider = String(body.provider ?? activeProvider);
        if (body.model) activeModel = String(body.model);
        return json({ ok: true });
      }

      if (p === "/api/v1/main/interrupt" || p.endsWith("/interrupt")) {
        const owner = p.includes("/threads/")
          ? decodeURIComponent(p.split("/")[4] ?? "main")
          : "main";
        demoActiveTurns.delete(owner);
        const interruptedTurnId = activeTurnIds.get(owner);
        if (interruptedTurnId !== undefined) {
          activeTurnIds.delete(owner);
          clearWorkerOwnershipForTurn(owner, interruptedTurnId);
        }
        emit({ type: "turn_finished", ownerId: owner, status: "interrupted" });
        return json({ ok: true });
      }

      if (p === "/api/v1/main/reset" || p.endsWith("/reset")) {
        latestSeq += 1;
        const entry: LedgerEntry = {
          seq: latestSeq,
          id: `ent_${latestSeq}`,
          actor: "system",
          createdAt: nowIso(0),
          refs: [],
          kind: "segment_sealed",
          segmentId: `seg_${latestSeq}`,
          provider: activeProvider,
          model: activeModel,
          reason: "session reset",
        };
        ledger = [...ledger, entry];
        emit({ type: "ledger_entry", entry });
        return json({ ok: true });
      }

      if (p === "/api/v1/threads") return json({ threads: Object.values(threads) });

      if (p === "/api/v1/threads/fork") {
        if (fixture === "tour") {
          return json(
            { error: "Guided walkthrough is read-only. Click Play to run the simulation." },
            403,
          );
        }
        const id = `thr_br_${Date.now().toString(36)}`;
        const title = String(body.title || body.prompt || "New branch").slice(0, 44);
        const goal = String(body.goal || body.prompt || "Explore from Main");
        const role = body.role === "worker" ? "worker" : "supervisor";
        const rec: ThreadRecord = {
          id,
          parentId: "main",
          rootAncestorId: "main",
          depth: 1,
          forkRef: `seq:${latestSeq}`,
          title,
          goal,
          role,
          status: "active",
          interactive: role === "supervisor",
          cwd: "/workspace/pitchfork",
          host: "atlas",
          wikiCommit,
          wikiPaths: [],
          createdAt: nowIso(0),
          updatedAt: nowIso(0),
        };
        threads[id] = rec;
        threadEvents[id] = body.prompt
          ? [{ seq: 1, ts: nowIso(0), kind: "message", actor: "human", text: String(body.prompt) }]
          : [];
        latestSeq += 1;
        const entry: LedgerEntry = {
          seq: latestSeq,
          id: `ent_${latestSeq}`,
          actor: "main",
          createdAt: nowIso(0),
          refs: [],
          kind: "thread_fork",
          threadId: id,
          title,
          goal,
          role,
          provider: activeProvider,
          model: activeModel,
          host: "atlas",
        };
        ledger = [...ledger, entry];
        emit({ type: "thread_updated", thread: rec });
        emit({ type: "ledger_entry", entry });
        if (body.prompt) {
          simulateReply(id, String(body.prompt), {
            forceWorker: role === "worker",
            summarizeMain: role === "worker",
          });
        }
        return json({ thread: rec });
      }

      if (p.startsWith("/api/v1/threads/")) {
        const parts = p.split("/");
        const id = decodeURIComponent(parts[4] ?? "");
        const action = parts[5];
        const thread = threads[id];
        if (!thread) return json({ error: "Thread not found" }, 404);
        if (!action) {
          return json({
            threadId: id,
            thread,
            events: threadEvents[id] ?? [],
            totalEvents: (threadEvents[id] ?? []).length,
            subtree: Object.values(threads).filter((t) => t.parentId === id),
          });
        }
        if (action === "message") {
          if (fixture === "tour") {
            return json(
              { error: "Guided walkthrough is read-only. Click Play to run the simulation." },
              403,
            );
          }
          const text = String(body.text ?? "").trim();
          if (demoActiveTurns.has(id) || (demoQueues[id]?.length ?? 0) > 0) {
            const item = enqueueDemoMessage(id, text);
            return json({ accepted: true, action: "queued", queued: true, item }, 202);
          }
          dispatchDemoMessage(id, text);
          return json({ accepted: true, action: "dispatched" }, 202);
        }
        if (action === "review") {
          return json({
            thread,
            revision: `rev_${id}`,
            ...(thread.landSummary ? { summary: thread.landSummary } : {}),
          });
        }
        if (action === "steer") {
          if (fixture === "tour") {
            return json(
              { error: "Guided walkthrough is read-only. Click Play to run the simulation." },
              403,
            );
          }
          return json({ ok: true });
        }
        if (action === "land") {
          const updated: ThreadRecord = {
            ...thread,
            status: "landed",
            landSummary: String(body.summary ?? "Landed"),
            updatedAt: nowIso(0),
            sealedAt: nowIso(0),
          };
          threads[id] = updated;
          emit({ type: "thread_updated", thread: updated });
          return json({ thread: updated });
        }
        if (action === "discard" || action === "close") {
          const updated: ThreadRecord = {
            ...thread,
            status: action === "close" ? "landed" : "discarded",
            updatedAt: nowIso(0),
            sealedAt: nowIso(0),
          };
          threads[id] = updated;
          cancelThreadTimers(id);
          const owned = activeWorkerOwners.get(id);
          activeWorkerOwners.delete(id);
          if (
            owned &&
            demoActiveTurns.has(owned.ownerId) &&
            activeTurnIds.get(owned.ownerId) === owned.turnId
          ) {
            demoActiveTurns.delete(owned.ownerId);
            activeTurnIds.delete(owned.ownerId);
            clearWorkerOwnershipForTurn(owned.ownerId, owned.turnId);
            emit({ type: "turn_finished", ownerId: owned.ownerId, status: "interrupted" });
          }
          emit({ type: "thread_updated", thread: updated });
          return json({ thread: updated });
        }
      }

      if (p.startsWith("/api/v1/approvals/") && p.endsWith("/resolve")) {
        const id = decodeURIComponent(p.split("/")[4] ?? "");
        const found = approvals.find((a) => a.id === id);
        approvals = approvals.filter((a) => a.id !== id);
        if (found) {
          emit({ type: "approval_resolved", approval: { ...found, status: "resolved" } });
          ledger = ledger.map((e) =>
            e.kind === "approval" && e.approvalId === id
              ? { ...e, status: "resolved", decision: JSON.stringify(body) }
              : e,
          );
        }
        emit({ type: "inbox_updated" });
        return json({ ok: true });
      }

      if (p === "/api/v1/wiki/tree") {
        return json({
          wikiCommit,
          entries: wikiEntries().map((e) => ({
            ...e,
            ...(fixture === "tour"
              ? {}
              : {
                  usage: demoWikiUsage[e.path] ?? {
                    path: e.path,
                    reads: 4,
                    mounts: 1,
                    hints: 2,
                    totalHits: 7,
                    lastUsedAt: nowIso(-240),
                    lastKind: "hint",
                  },
                }),
          })),
        });
      }

      if (p === "/api/v1/wiki/node") {
        if (req.method === "POST") {
          const wp = String(body.path ?? "");
          const content = String(body.content ?? "");
          const existing = wikiNodes[wp];
          wikiNodes[wp] = {
            title: existing?.title ?? wp.split("/").pop() ?? wp,
            summary: existing?.summary ?? String(body.reason ?? "Updated from Desktop"),
            raw: content,
          };
          return json({ gitCommit: "b7c91e04a112" });
        }
        const wp = url.searchParams.get("path") ?? "/root.md";
        const node = wikiNodes[wp];
        if (!node) return json({ error: "Wiki node not found" }, 404);
        return json({
          node: { path: wp, raw: node.raw, title: node.title, summary: node.summary },
        });
      }

      if (p === "/api/v1/wiki/proposals") return json({ proposals });

      if (p.startsWith("/api/v1/wiki/proposals/")) {
        const parts = p.split("/");
        const id = decodeURIComponent(parts[5] ?? "");
        const action = parts[6];
        const found = proposals.find((pr) => pr.id === id);
        proposals = proposals.filter((pr) => pr.id !== id);
        if (found) {
          emit({
            type: "wiki_proposal_resolved",
            proposal: { ...found, status: action === "approve" ? "approved" : "rejected" },
          });
        }
        emit({ type: "inbox_updated" });
        return json({ ok: true });
      }

      if (p.startsWith("/api/v1/pages/")) {
        const method = p.split("/")[4];
        if (method === "pagesList") return json(Object.values(pages));
        if (method === "pagesRead") {
          const id = String(body.id ?? "pg_desktop_spec");
          const pg = pages[id];
          return pg ? json(pg) : json({ error: "Page not found" }, 404);
        }
        if (method === "pagesCreate") {
          const id = `pg_${Date.now().toString(36)}`;
          const pg: PageDetail = {
            id,
            relPath: `notes/${id}.md`,
            title: String(body.title ?? "Untitled page"),
            kind: "note",
            status: "active",
            pinned: false,
            rev: "rev_01",
            createdAt: nowIso(0),
            updatedAt: nowIso(0),
            bodyPreview: String(body.body ?? "").slice(0, 100),
            openCommentCount: 0,
            body: String(body.body ?? "# Untitled\n"),
            comments: [],
          };
          pages[id] = pg;
          pageRevisions[id] = [{ sha: "01a0001", message: "Created page", createdAt: nowIso(0) }];
          emit({ type: "pages_updated" });
          return json(pg);
        }
        if (method === "pagesEdit") {
          const id = String(body.id ?? "");
          const pg = pages[id];
          if (!pg) return json({ error: "Page not found" }, 404);
          const nextRev = `rev_${Date.now().toString(36).slice(-4)}`;
          pg.body = String(body.body ?? pg.body);
          if (body.title) pg.title = String(body.title);
          pg.rev = nextRev;
          pg.updatedAt = nowIso(0);
          pageRevisions[id] = [
            { sha: nextRev.slice(4), message: "Edited in Pitchfork Desktop", createdAt: nowIso(0) },
            ...(pageRevisions[id] ?? []),
          ];
          emit({ type: "pages_updated" });
          return json(pg);
        }
        if (method === "pagesRevisions") {
          return json(pageRevisions[String(body.id ?? "")] ?? []);
        }
        if (method === "pagesDiff") {
          return json({
            diff: `--- a/page.md\n+++ b/page.md\n@@ -1,4 +1,5 @@\n # Desktop Workbench Spec\n-Legacy top toolbar\n+Floating selection bubble bar (zero fixed top formatting chrome)\n+Subtle thin native transcript scrollbar`,
          });
        }
        if (method === "pagesRestore") {
          const pg = pages[String(body.id ?? "")];
          return pg ? json(pg) : json({ error: "Page not found" }, 404);
        }
        if (method === "pagesCommentAdd") {
          const pg = pages[String(body.pageId ?? "")];
          if (!pg) return json({ error: "Page not found" }, 404);
          const state = body.state === "draft" ? "draft" : "open";
          const comment: PageComment = {
            id: `pc_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
            pageId: pg.id,
            body: String(body.body ?? ""),
            ...(body.quote ? { quote: String(body.quote) } : {}),
            ...(body.sectionHeading ? { sectionHeading: String(body.sectionHeading) } : {}),
            author: "human",
            status: state,
            state,
            createdAt: nowIso(0),
          };
          pg.comments = [...pg.comments, comment];
          pg.openCommentCount = pg.comments.filter((c) => c.status === "open").length;
          if (state === "open") emit({ type: "pages_updated" });
          return json(comment);
        }
        if (method === "pagesCommentUpdate") {
          const pg = pages[String(body.pageId ?? "")];
          const c = pg?.comments.find((x) => x.id === body.commentId);
          if (!pg || !c) return json({ error: "Comment not found" }, 404);
          if (typeof body.body === "string") c.body = body.body;
          return json(c);
        }
        if (method === "pagesCommentDelete") {
          const pg = pages[String(body.pageId ?? "")];
          if (pg) pg.comments = pg.comments.filter((x) => x.id !== body.commentId);
          return json({ ok: true });
        }
      }

      if (p.startsWith("/api/v1/designs/")) {
        const method = p.split("/")[4];
        if (method === "designsList") return json(Object.values(designs));
        if (method === "designsCreate") {
          const id = `dsn_${Date.now().toString(36)}`;
          const created: DesignDetail = {
            id,
            title: String(body.title ?? "Untitled design"),
            status: "active",
            rev: "drev_01",
            updatedAt: nowIso(0),
            rounds: [{ round: 1, title: "Round 1" }],
            screens: [],
            openCommentCount: 0,
            draftCommentCount: 0,
            comments: [],
          };
          designs[id] = created;
          emit({ type: "designs_updated" });
          return json(created);
        }
        if (method === "designsRead") {
          const id = String(body.id ?? "dsn_workbench_v2");
          const d = designs[id];
          return d ? json(d) : json({ error: "Design not found" }, 404);
        }
        if (method === "designsRevisions") {
          const d = designs[String(body.id ?? "")];
          if (!d) return json({ error: "Design not found" }, 404);
          const sid = body.screenId ? String(body.screenId) : undefined;
          return json(
            [3, 2, 1].map((n) => ({
              sha: `${d.id.slice(-4)}${n}a${n}b${n}c`,
              message: `Round ${n}${sid ? ` · ${sid}` : ""}`,
              createdAt: nowIso(-n * 90),
              designId: d.id,
              ...(sid ? { screenId: sid } : {}),
            })),
          );
        }
        if (method === "designsCommentAdd") {
          const d = designs[String(body.designId ?? "")];
          if (!d) return json({ error: "Design not found" }, 404);
          const state = body.state === "draft" ? "draft" : "open";
          const comment = {
            id: `dc_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
            designId: d.id,
            screenId: String(body.screenId ?? d.screens[0]?.id ?? ""),
            body: String(body.body ?? ""),
            pin: d.comments.length + 1,
            state,
            ...(body.anchor ? { anchor: body.anchor as { x: number; y: number } } : {}),
            ...(body.region
              ? { region: body.region as { x1: number; y1: number; x2: number; y2: number } }
              : {}),
            createdAt: nowIso(0),
          } as const;
          d.comments.push(comment);
          return json(comment);
        }
        if (method === "designsCommentUpdate") {
          const d = designs[String(body.designId ?? "")];
          const c = d?.comments.find((x) => x.id === body.commentId);
          if (!d || !c) return json({ error: "Comment not found" }, 404);
          if (typeof body.body === "string") c.body = body.body;
          return json(c);
        }
        if (method === "screenHtml") {
          const sid = String(body.screenId ?? "");
          const html = DEMO_DESIGN_HTML[sid];
          if (!html) return json({ error: "Screen not found" }, 404);
          return json({
            designId: String(body.designId ?? ""),
            screenId: sid,
            html,
            rawHtml: html,
            version: 1,
          });
        }
        if (method === "designsCommentDelete") {
          const d = designs[String(body.designId ?? "")];
          if (d) d.comments = d.comments.filter((x) => x.id !== body.commentId);
          return json({ ok: true });
        }
      }

      if (p === "/api/v1/library") {
        return json({ pages: Object.values(pages), designs: Object.values(designs) });
      }

      if (p === "/api/v1/reviews/send") {
        if (fixture === "tour") {
          return json(
            { error: "Guided walkthrough is read-only. Click Play to run the simulation." },
            403,
          );
        }
        // Mirrors fkd: items[] of { artifactKind, artifactId, commentIds } → mark sent.
        const items = Array.isArray(body.items)
          ? (body.items as Array<Record<string, unknown>>)
          : [];
        if (!items.length) {
          return json(
            { error: "Provide items[] or single-artifact artifactKind and artifactId" },
            400,
          );
        }
        const target = String(body.targetThreadId ?? "main");
        const sentBodies: string[] = [];
        const sentCommentIds: string[] = [];
        for (const item of items) {
          const ids = new Set(Array.isArray(item.commentIds) ? item.commentIds.map(String) : []);
          if (item.artifactKind === "page") {
            const pg = pages[String(item.artifactId)];
            for (const c of pg?.comments ?? []) {
              if (!ids.has(c.id) || c.state === "resolved") continue;
              c.state = "open";
              c.status = "open";
              sentBodies.push(`- [page:${pg?.id}] ${c.body}`);
              sentCommentIds.push(c.id);
            }
            if (pg) pg.openCommentCount = pg.comments.filter((c) => c.status === "open").length;
          } else if (item.artifactKind === "design") {
            const ds = designs[String(item.artifactId)];
            for (const c of ds?.comments ?? []) {
              if (!ids.has(c.id) || c.state === "resolved") continue;
              c.state = "open";
              sentBodies.push(`- [design:${ds?.id}] ${c.body}`);
              sentCommentIds.push(c.id);
            }
            if (ds) ds.openCommentCount = ds.comments.filter((c) => c.state === "open").length;
          }
        }
        if (!sentBodies.length) {
          return json({ error: "No draft or open comments selected to send" }, 400);
        }
        latestSeq += 1;
        const summaryText = `Review feedback (${sentBodies.length}):\n${sentBodies.join("\n")}`;
        const entry: LedgerEntry = {
          seq: latestSeq,
          id: `ent_${latestSeq}`,
          actor: "human",
          createdAt: nowIso(0),
          refs: [],
          kind: "message",
          role: "human",
          text: summaryText,
        };
        ledger = [...ledger, entry];
        emit({ type: "ledger_entry", entry });
        emit({ type: "pages_updated" });
        emit({ type: "designs_updated" });
        simulateReply(target, summaryText);
        return json({
          ok: true,
          reviewBatchId: `rev_${Date.now().toString(36)}`,
          targetThreadId: target,
          sentCount: sentBodies.length,
          sentCommentIds,
          fallbackToMain: false,
        });
      }

      if (p === "/api/v1/audio/transcribe") {
        return json({
          text: "Swap the workbench to the left and verify the thin transcript scrollbar stays subtle.",
        });
      }

      if (p === "/api/v1/mcp/call") {
        const name = String(body.name ?? "");
        const args = (body.arguments as Record<string, unknown>) ?? {};
        if (name === "topics_list") {
          return json({ result: { topics } });
        }
        if (name === "topics_upsert") {
          const id =
            typeof args.id === "string" && args.id.trim()
              ? args.id.trim()
              : `top_${Date.now().toString(36)}`;
          const idx = topics.findIndex((t) => t.id === id);
          const existing = idx >= 0 ? topics[idx] : undefined;
          const next: Topic = {
            id,
            title: String(args.title ?? existing?.title ?? "Untitled topic").trim(),
            status: String(args.status ?? existing?.status ?? "active"),
            summary: String(args.summary ?? existing?.summary ?? ""),
            nextAction:
              args.next_action !== undefined
                ? String(args.next_action)
                : (existing?.nextAction ?? null),
            threadIds: existing?.threadIds ?? [],
            pageIds: existing?.pageIds ?? [],
            designIds: existing?.designIds ?? [],
            updatedAt: nowIso(0),
            lastTouchedAt: nowIso(0),
          };
          if (idx >= 0) topics[idx] = next;
          else topics.unshift(next);
          emit({ type: "extension_updated", extensionId: "topics" });
          emit({ type: "status_board_updated" });
          return json({ result: { topic: next } });
        }
        if (name === "topics_update") {
          const id = String(args.id ?? "");
          const idx = topics.findIndex((t) => t.id === id);
          const existing = idx >= 0 ? topics[idx] : undefined;
          if (!existing) return json({ error: `Unknown topic: ${id}` }, 404);
          const next: Topic = {
            ...existing,
            ...(args.title !== undefined ? { title: String(args.title).trim() } : {}),
            ...(args.status !== undefined ? { status: String(args.status) } : {}),
            ...(args.summary !== undefined ? { summary: String(args.summary) } : {}),
            ...(args.next_action !== undefined ? { nextAction: String(args.next_action) } : {}),
            updatedAt: nowIso(0),
            lastTouchedAt: nowIso(0),
          };
          topics[idx] = next;
          emit({ type: "extension_updated", extensionId: "topics" });
          emit({ type: "status_board_updated" });
          return json({ result: { topic: next } });
        }
      }

      if (p.startsWith("/api/v1/ext/tasks/actions/")) {
        const action = decodeURIComponent(p.split("/").pop() ?? "");
        if (action === "queue_state") {
          const ownerId = typeof body.ownerId === "string" ? body.ownerId : "main";
          return json({
            ok: true,
            data: {
              ownerId,
              settings: { ownerId, autoAdvance, pausedReason: null, activeTaskId: null },
              items: demoQueues[ownerId] ?? [],
            },
          });
        }
        if (action !== "toggle_pause" && action !== "set_auto_advance") {
          return json({ error: `Unknown action: ${action}` }, 404);
        }
        const paused =
          typeof body.paused === "boolean"
            ? body.paused
            : typeof body.autoAdvance === "boolean"
              ? !body.autoAdvance
              : autoAdvance;
        autoAdvance = !paused;
        emit({ type: "extension_updated", extensionId: "tasks" });
        return json({
          ok: true,
          message: paused ? "Paused queue on main." : "Resumed queue on main.",
          data: { settings: { autoAdvance } },
          refresh: true,
        });
      }

      if (p === "/api/v1/files") {
        const inferLang = (name: string) => {
          const ext = name.split(".").pop()?.toLowerCase() ?? "";
          const map: Record<string, string> = {
            ts: "typescript",
            tsx: "typescript",
            js: "javascript",
            jsx: "javascript",
            mjs: "javascript",
            cjs: "javascript",
            json: "json",
            md: "markdown",
            mdx: "markdown",
            css: "css",
            html: "html",
            rs: "rust",
            py: "python",
            sh: "bash",
            sql: "sql",
            diff: "diff",
            txt: "text",
          };
          return map[ext] ?? "text";
        };
        const storeKey = "__demoFiles";
        const demoGlobals = globalThis as Record<string, unknown>;
        if (!demoGlobals[storeKey]) {
          demoGlobals[storeKey] = {
            "/workspace/demo/README.md": {
              content:
                "# Demo Project\n\nOpen files in the Workbench with line highlights and quick edits.\n\n## Commands\n\n```bash\npnpm typecheck\npnpm test\npnpm build\n```\n",
              mtimeMs: 1_700_000_000_000,
            },
            "/workspace/demo/src/app.ts": {
              content:
                'export function greet(name: string): string {\n  const clean = name.trim() || "world";\n  return `Hello, ${clean}!`;\n}\n',
              mtimeMs: 1_700_000_000_000,
            },
          };
        }
        const filesMap = demoGlobals[storeKey] as Record<
          string,
          { content: string; mtimeMs: number; readonly?: boolean }
        >;

        if (req.method === "GET") {
          const filePath = url.searchParams.get("path") ?? "";
          const name = filePath.split("/").filter(Boolean).pop() ?? filePath;
          const matchingPage = Object.values(pages).find(
            (pg) => pg.relPath && filePath.endsWith(`/pages/${pg.relPath.replace(/^\/+/, "")}`),
          );
          const existing = filesMap[filePath];
          if (!existing && !matchingPage) {
            return json({ error: `File not found: ${filePath}` }, 404);
          }
          const content = existing?.content ?? matchingPage?.body ?? "";
          const lineCount = content === "" ? 0 : content.replace(/\n$/, "").split("\n").length;
          return json({
            path: filePath,
            name,
            language: inferLang(name),
            content,
            lineCount,
            sizeBytes: new TextEncoder().encode(content).byteLength,
            mtimeMs: existing?.mtimeMs ?? Date.now(),
            binary: false,
            readonly: Boolean(existing?.readonly),
            ...(matchingPage
              ? { resolvedTarget: { kind: "page", id: matchingPage.id, title: matchingPage.title } }
              : {}),
          });
        }

        if (req.method === "PUT") {
          const filePath = String(body.path ?? "");
          const content = typeof body.content === "string" ? body.content : "";
          const expectedMtimeMs =
            typeof body.expectedMtimeMs === "number" ? body.expectedMtimeMs : undefined;
          const existing = filesMap[filePath];
          if (existing && expectedMtimeMs !== undefined && existing.mtimeMs !== expectedMtimeMs) {
            return json({ error: "File modified on disk", currentMtimeMs: existing.mtimeMs }, 409);
          }
          const nextMtime = Date.now();
          filesMap[filePath] = { content, mtimeMs: nextMtime };
          const lineCount = content === "" ? 0 : content.replace(/\n$/, "").split("\n").length;
          return json({
            ok: true,
            path: filePath,
            sizeBytes: new TextEncoder().encode(content).byteLength,
            lineCount,
            mtimeMs: nextMtime,
          });
        }
      }

      if (p === "/api/v1/blobs" && req.method === "POST") {
        const b64 = String(body.contentBase64 ?? "");
        const mimeType =
          typeof body.mimeType === "string" && body.mimeType.trim()
            ? body.mimeType.trim()
            : "application/octet-stream";
        const sizeBytes = Math.floor((b64.length * 3) / 4);
        const hash = `sha256:demo_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
        demoBlobs.set(hash, { contentBase64: b64, mimeType });
        return json({ hash, sizeBytes });
      }

      if (p.startsWith("/api/v1/blobs/") && req.method === "GET") {
        const hash = decodeURIComponent(p.slice("/api/v1/blobs/".length));
        const stored = demoBlobs.get(hash);
        if (!stored) return json({ error: "Blob not found" }, 404);
        return {
          status: 200,
          contentType: stored.mimeType,
          body: "",
          bodyBase64: stored.contentBase64,
        };
      }

      if (p === "/api/v1/theme/weather" && req.method === "GET") {
        return json({
          place: { name: "Kyoto", latitude: 35.0, longitude: 135.8, source: "city" },
          weather: {
            kind: "cloud",
            code: 2,
            cloud: 0.35,
            rain: 0,
            snow: 0,
            fog: 0,
            temperature: 14,
            observedAt: Date.now(),
          },
        });
      }

      if (p === "/api/v1/theme/weather/search" && req.method === "GET") {
        return json({ results: [] });
      }

      if (p === "/api/v1/theme/weather/city" && req.method === "POST") {
        if (body.city === null) {
          return json({ place: null, weather: null });
        }
        const hasCoords = body.latitude !== undefined || body.longitude !== undefined;
        if (hasCoords) {
          const name = typeof body.name === "string" ? body.name.trim() : "";
          const lat = body.latitude;
          const lon = body.longitude;
          if (!name || name.length > 160) {
            return json({ error: "Place name must be 1–160 characters." }, 400);
          }
          if (
            typeof lat !== "number" ||
            !Number.isFinite(lat) ||
            lat < -90 ||
            lat > 90 ||
            typeof lon !== "number" ||
            !Number.isFinite(lon) ||
            lon < -180 ||
            lon > 180
          ) {
            return json(
              {
                error:
                  "Coordinates must be finite with latitude in [-90, 90] and longitude in [-180, 180].",
              },
              400,
            );
          }
          const country =
            typeof body.country === "string" && body.country.trim()
              ? `, ${body.country.trim()}`
              : "";
          const label = name.includes(",") ? name : `${name}${country}`;
          return json({
            place: {
              name: label,
              latitude: Math.round(lat * 10) / 10,
              longitude: Math.round(lon * 10) / 10,
              source: "city",
            },
            weather: null,
          });
        }
        const name = typeof body.city === "string" ? body.city.trim() : "";
        if (!name || name.length > 120) {
          return json({ error: "City name must be 1–120 characters." }, 400);
        }
        return json({
          place: { name, latitude: 35.0, longitude: 135.8, source: "city" },
          weather: null,
        });
      }

      if (p === "/api/v1/theme/sky" && req.method === "GET") {
        return json({
          place: { name: "Kyoto", latitude: 35.0, longitude: 135.8, source: "city" },
          view: "follow",
          previewAt: null,
        });
      }

      if (p === "/api/v1/theme/sky" && req.method === "POST") {
        return json({
          place: { name: "Kyoto", latitude: 35.0, longitude: 135.8, source: "city" },
          view: typeof body.view === "string" ? body.view : "follow",
          previewAt: typeof body.previewAt === "number" ? body.previewAt : null,
        });
      }

      return json({ error: "Unknown API route" }, 404);
    },
  };

  return {
    transport,
    ...(fixture === "tour" ? { setTourBeat: applyTourBeat, tourControls } : {}),
    subscribe(listener) {
      simulationDisposed = false;
      listeners.add(listener);
      return {
        close() {
          listeners.delete(listener);
          if (listeners.size > 0) return;
          simulationDisposed = true;
          demoActiveTurns.clear();
          activeTurnIds.clear();
          threadTimers.clear();
          activeWorkerOwners.clear();
          for (const timer of simulationTimers) clearTimeout(timer);
          simulationTimers.clear();
        },
      };
    },
  };
}
