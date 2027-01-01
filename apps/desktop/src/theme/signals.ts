import { CENTER_ANCHOR, MAX_WORKERS, workerAnchor, workerSeed } from "./scene/contract";

export type WorkerState = "running" | "needs-you" | "failed" | "done";

export interface SceneSignals {
  scopeId: string | null;
  workers: readonly { threadId: string; status: WorkerState }[];
  conversations: readonly { threadId: string; running: boolean; needsYou: boolean }[];
}

export const NO_SIGNALS: SceneSignals = { scopeId: null, workers: [], conversations: [] };

export interface PitchforkWorkerInput {
  id: string;
  status: string;
  interactive?: boolean;
  sealedAt?: string;
}

export interface PitchforkSignalInput {
  scopeId: string;
  threads: Readonly<Record<string, PitchforkWorkerInput>>;
  pendingApprovalCount: number;
  waitingOnUserCount?: number;
  mainStreaming: boolean;
  /** Worker IDs that were running in the previous snapshot so atomic seal transitions still emit ripples. */
  previousRunningIds?: ReadonlySet<string>;
}

const RUNNING_SET = new Set(["running", "starting", "streaming", "active", "working", "queued"]);
const NEEDS_YOU_SET = new Set(["waiting_for_approval", "waiting_for_user", "blocked", "needs_you"]);
const FAILED_SET = new Set(["failed", "error", "errored"]);

/** Pure mapper from Pitchfork Desktop runtime state into shader scene signals. */
export function derivePitchforkSignals(input: PitchforkSignalInput): SceneSignals {
  const workers: { threadId: string; status: WorkerState }[] = [];
  const prevRunning = input.previousRunningIds;
  for (const thread of Object.values(input.threads)) {
    if (thread.interactive) continue;
    const raw = thread.status.toLowerCase();
    const justFinished = prevRunning?.has(thread.id) ?? false;
    // Skip sealed historical rows before sorting unless this exact worker just transitioned from running.
    if (thread.sealedAt) {
      if (justFinished) {
        workers.push({ threadId: thread.id, status: FAILED_SET.has(raw) ? "failed" : "done" });
      }
      continue;
    }
    if (RUNNING_SET.has(raw)) {
      workers.push({ threadId: thread.id, status: "running" });
    } else if (NEEDS_YOU_SET.has(raw)) {
      workers.push({ threadId: thread.id, status: "needs-you" });
    } else if (justFinished && FAILED_SET.has(raw)) {
      workers.push({ threadId: thread.id, status: "failed" });
    } else if (
      justFinished &&
      (raw === "ready_to_land" ||
        raw === "completed" ||
        raw === "done" ||
        raw === "landed" ||
        raw === "discarded")
    ) {
      workers.push({ threadId: thread.id, status: "done" });
    } else if (!prevRunning) {
      if (FAILED_SET.has(raw)) {
        workers.push({ threadId: thread.id, status: "failed" });
      } else if (raw === "ready_to_land") {
        workers.push({ threadId: thread.id, status: "done" });
      }
    }
  }
  if (workers.length > 1) {
    workers.sort((a, b) => a.threadId.localeCompare(b.threadId));
  }

  const waiting = input.pendingApprovalCount > 0 || (input.waitingOnUserCount ?? 0) > 0;
  return {
    scopeId: input.scopeId,
    workers,
    conversations: [
      {
        threadId: "main",
        running: input.mainStreaming,
        needsYou: waiting,
      },
    ],
  };
}

export function workerSlots(workers: SceneSignals["workers"]): Map<string, number> {
  const slots = new Map<string, number>();
  for (const worker of workers) {
    if (worker.status !== "running" || slots.size >= MAX_WORKERS) continue;
    slots.set(worker.threadId, slots.size);
  }
  return slots;
}

export function needsYou(signals: SceneSignals): boolean {
  return (
    signals.workers.some((worker) => worker.status === "needs-you") ||
    signals.conversations.some((row) => row.needsYou)
  );
}

export interface SceneEvent {
  kind: "finished" | "error";
  threadId: string;
  x: number;
  y: number;
}

export function sceneEvents(previous: SceneSignals, next: SceneSignals): SceneEvent[] {
  if (!previous.scopeId || previous.scopeId !== next.scopeId) return [];
  const events: SceneEvent[] = [];
  const slots = workerSlots(previous.workers);
  const before = new Map(previous.workers.map((worker) => [worker.threadId, worker.status]));
  for (const worker of next.workers) {
    if (
      before.get(worker.threadId) !== "running" ||
      worker.status === "running" ||
      worker.status === "needs-you"
    ) {
      continue;
    }
    const slot = slots.get(worker.threadId);
    const anchor = slot === undefined ? CENTER_ANCHOR : workerAnchor(workerSeed(slot));
    events.push({
      kind: worker.status === "failed" ? "error" : "finished",
      threadId: worker.threadId,
      ...anchor,
    });
  }
  const running = new Set(
    previous.conversations.filter((row) => row.running).map((row) => row.threadId),
  );
  for (const row of next.conversations) {
    if (running.has(row.threadId) && !row.running) {
      events.push({ kind: "finished", threadId: row.threadId, ...CENTER_ANCHOR });
    }
  }
  return events;
}
