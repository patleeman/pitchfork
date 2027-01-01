import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  DaemonRestartCancelResult,
  DaemonRestartRequest,
  DaemonRestartScheduleResult,
  RouteContext,
} from "./context.js";
import { readJsonBody, sendJson } from "./context.js";

export const DEFAULT_RESTART_MAX_WAIT_MS = 5 * 60 * 1000;
const MAX_RESTART_DELAY_MS = 60_000;
const MAX_RESTART_MAX_WAIT_MS = 60 * 60 * 1000;

export interface DaemonRestartPlan {
  readonly whenIdle: boolean;
  readonly waitForWorkers: boolean;
  readonly delayMs: number;
  readonly maxWaitMs: number;
}

export interface DaemonRestartController {
  requestRestart(req?: DaemonRestartRequest): DaemonRestartScheduleResult;
  cancelRestart(): DaemonRestartCancelResult;
  clearTimer(): void;
  setCloseDaemon(closeFn: () => Promise<void>): void;
  getScheduled(): DaemonRestartPlan | null;
}

export function createDaemonRestartController(options: {
  readonly isIdle: (waitForWorkers: boolean) => boolean;
  readonly isClosing: () => boolean;
  readonly pollIntervalMs?: number;
  readonly defaultMaxWaitMs?: number;
  readonly onRestart?: (info: {
    readonly whenIdle: boolean;
    readonly waitForWorkers: boolean;
    readonly delayMs: number;
  }) => Promise<void> | void;
  readonly onRestartError?: (err: unknown) => void;
  readonly onRestartTimeout?: (plan: DaemonRestartPlan) => void;
}): DaemonRestartController {
  let restartScheduled: DaemonRestartPlan | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let closeDaemonRef: (() => Promise<void>) | null = null;
  let generation = 0;

  const pollIntervalMs = Math.max(10, Math.floor(options.pollIntervalMs ?? 250));
  const defaultMaxWaitMs = Math.max(
    10,
    Math.min(
      MAX_RESTART_MAX_WAIT_MS,
      Math.floor(options.defaultMaxWaitMs ?? DEFAULT_RESTART_MAX_WAIT_MS),
    ),
  );

  const clearTimer = () => {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  };

  const cancelRestart = (): DaemonRestartCancelResult => {
    const previous = restartScheduled;
    generation += 1;
    clearTimer();
    restartScheduled = null;
    return {
      ok: true,
      cancelled: previous !== null,
      previous: previous ? { ...previous } : null,
    };
  };

  const requestRestart = (req?: DaemonRestartRequest): DaemonRestartScheduleResult => {
    const whenIdle = req?.whenIdle ?? true;
    const waitForWorkers = req?.waitForWorkers ?? true;
    const rawDelay = req?.delayMs;
    const delayMs =
      typeof rawDelay === "number" && Number.isFinite(rawDelay) && rawDelay >= 0
        ? Math.min(MAX_RESTART_DELAY_MS, Math.floor(rawDelay))
        : 1500;
    const rawMaxWait = req?.maxWaitMs;
    const maxWaitMs =
      typeof rawMaxWait === "number" && Number.isFinite(rawMaxWait) && rawMaxWait > 0
        ? Math.min(MAX_RESTART_MAX_WAIT_MS, Math.floor(rawMaxWait))
        : defaultMaxWaitMs;

    if (restartScheduled) {
      return {
        accepted: true,
        status: "already_scheduled",
        ...restartScheduled,
      };
    }

    const plan: DaemonRestartPlan = { whenIdle, waitForWorkers, delayMs, maxWaitMs };
    restartScheduled = plan;
    const myGen = ++generation;
    const deadlineAt = Date.now() + plan.maxWaitMs;

    const trigger = () => {
      if (myGen !== generation || options.isClosing()) return;
      const run = options.onRestart
        ? Promise.resolve().then(() =>
            options.onRestart!({
              whenIdle: plan.whenIdle,
              waitForWorkers: plan.waitForWorkers,
              delayMs: plan.delayMs,
            }),
          )
        : closeDaemonRef
          ? Promise.resolve().then(() => closeDaemonRef!())
          : Promise.reject(new Error("Daemon close handler is not initialized"));

      void run.catch((err) => {
        if (myGen === generation) {
          restartScheduled = null;
          clearTimer();
        }
        if (options.onRestartError) {
          options.onRestartError(err);
        } else {
          console.error("Daemon restart failed:", err instanceof Error ? err.message : String(err));
        }
      });
    };

    const waitDelayThenTrigger = () => {
      if (myGen !== generation || options.isClosing()) return;
      restartTimer = setTimeout(() => {
        restartTimer = null;
        if (myGen !== generation || options.isClosing()) return;
        if (plan.whenIdle && !options.isIdle(plan.waitForWorkers)) {
          poll();
          return;
        }
        trigger();
      }, plan.delayMs);
      restartTimer.unref?.();
    };

    const poll = () => {
      if (myGen !== generation || options.isClosing()) return;
      if (!plan.whenIdle || options.isIdle(plan.waitForWorkers)) {
        waitDelayThenTrigger();
        return;
      }
      if (Date.now() >= deadlineAt) {
        restartScheduled = null;
        clearTimer();
        if (options.onRestartTimeout) {
          options.onRestartTimeout(plan);
        } else {
          console.warn(
            `Daemon idle restart timed out after ${plan.maxWaitMs}ms waiting for active turns/workers.`,
          );
        }
        return;
      }
      const remainingMs = Math.max(1, deadlineAt - Date.now());
      restartTimer = setTimeout(
        () => {
          restartTimer = null;
          poll();
        },
        Math.min(pollIntervalMs, remainingMs),
      );
      restartTimer.unref?.();
    };

    poll();

    return {
      accepted: true,
      status: "scheduled",
      ...plan,
    };
  };

  return {
    requestRestart,
    cancelRestart,
    clearTimer,
    setCloseDaemon: (closeFn) => {
      closeDaemonRef = closeFn;
    },
    getScheduled: () => (restartScheduled ? { ...restartScheduled } : null),
  };
}

export async function handleDaemonRestartRoutes(
  ctx: RouteContext,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (method === "POST" && pathname === "/api/v1/daemon/restart") {
    const body = await readJsonBody(req);
    const whenIdle =
      typeof body["whenIdle"] === "boolean"
        ? body["whenIdle"]
        : typeof body["when_idle"] === "boolean"
          ? body["when_idle"]
          : true;
    const waitForWorkers =
      typeof body["waitForWorkers"] === "boolean"
        ? body["waitForWorkers"]
        : typeof body["wait_for_workers"] === "boolean"
          ? body["wait_for_workers"]
          : true;
    const rawDelay =
      typeof body["delayMs"] === "number"
        ? body["delayMs"]
        : typeof body["delay_ms"] === "number"
          ? body["delay_ms"]
          : undefined;
    const rawMaxWait =
      typeof body["maxWaitMs"] === "number"
        ? body["maxWaitMs"]
        : typeof body["max_wait_ms"] === "number"
          ? body["max_wait_ms"]
          : undefined;
    const scheduled = ctx.requestRestart({
      whenIdle,
      waitForWorkers,
      ...(rawDelay !== undefined ? { delayMs: rawDelay } : {}),
      ...(rawMaxWait !== undefined ? { maxWaitMs: rawMaxWait } : {}),
    });
    sendJson(res, 202, scheduled);
    return true;
  }

  if (method === "POST" && pathname === "/api/v1/daemon/restart/cancel") {
    sendJson(res, 200, ctx.cancelRestart());
    return true;
  }

  return false;
}
