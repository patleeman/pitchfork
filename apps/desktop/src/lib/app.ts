// Application state and controller barrel.
// Cohesive modules live under `./app/` so every existing import from `lib/app`
// continues to work with zero churn while keeping each concern focused and small.

export * from "./app/caches";
export * from "./app/connection";
export * from "./app/mutations";
export * from "./app/nav";
export * from "./app/state";
export {
  clearPendingDeltas,
  contextFromStatus,
  flushPendingDeltas,
  formatAttentionNotification,
  handleEvent,
  resetNotifiedAttentionIds,
  seedNotifiedAttentionIds,
  setAttentionNotificationSink,
  shouldNotifyAttentionItem,
  subscribeThreadEvents,
  turnsFromStatus,
} from "./app/turns-deltas";
