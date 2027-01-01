// Bounded back/forward navigation history for the Desktop shell.
//
// A "place" is a small snapshot of everything the user is looking at: which
// branch (or Main) is stepped into, the Topic filter, and the active Workbench
// tab (including which artifact or Wiki page it shows). Pushing a snapshot
// that is identical to the current one is a no-op, and applying a snapshot
// during back/forward replay never records new entries.

export interface NavSnapshot {
  branchId: string | null;
  topicFilter: string | null;
  topicFilters?: string[];
  activeTabId: string | null;
  activeTabKind: string | null;
  activeArtifactId: string | null;
  activeWikiPath: string | null;
}

export const NAV_HISTORY_LIMIT = 100;

function normalizedFilters(snap: NavSnapshot): string[] {
  if (snap.topicFilters) return snap.topicFilters;
  return snap.topicFilter ? [snap.topicFilter] : [];
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function sameNavSnapshot(a: NavSnapshot, b: NavSnapshot): boolean {
  return (
    a.branchId === b.branchId &&
    a.topicFilter === b.topicFilter &&
    sameStringArray(normalizedFilters(a), normalizedFilters(b)) &&
    a.activeTabId === b.activeTabId &&
    a.activeTabKind === b.activeTabKind &&
    a.activeArtifactId === b.activeArtifactId &&
    a.activeWikiPath === b.activeWikiPath
  );
}

export class NavHistory {
  private past: NavSnapshot[] = [];
  private future: NavSnapshot[] = [];
  private current: NavSnapshot;
  private readonly limit: number;
  private replayDepth = 0;

  constructor(initial: NavSnapshot, limit: number = NAV_HISTORY_LIMIT) {
    this.current = initial;
    this.limit = Math.max(1, limit);
  }

  get snapshot(): NavSnapshot {
    return this.current;
  }

  get canGoBack(): boolean {
    return this.past.length > 0;
  }

  get canGoForward(): boolean {
    return this.future.length > 0;
  }

  /** Number of recorded steps behind the current place. */
  get depth(): number {
    return this.past.length;
  }

  isReplaying(): boolean {
    return this.replayDepth > 0;
  }

  /**
   * Records a user-driven navigation transition. Identical adjacent states are
   * skipped and anything pushed while replaying back/forward is ignored.
   * Returns true when the history actually moved.
   */
  push(next: NavSnapshot): boolean {
    if (this.isReplaying()) return false;
    if (sameNavSnapshot(this.current, next)) return false;
    this.past.push(this.current);
    if (this.past.length > this.limit) {
      this.past.splice(0, this.past.length - this.limit);
    }
    this.current = next;
    this.future = [];
    return true;
  }

  /** Steps back one entry and returns the restored snapshot, or null at the start. */
  back(): NavSnapshot | null {
    const prev = this.past.pop();
    if (!prev) return null;
    this.future.push(this.current);
    this.current = prev;
    return prev;
  }

  /** Steps forward one entry and returns the restored snapshot, or null at the end. */
  forward(): NavSnapshot | null {
    const next = this.future.pop();
    if (!next) return null;
    this.past.push(this.current);
    this.current = next;
    return next;
  }

  /**
   * Runs `apply` with recording suspended, so state changes caused by back or
   * forward navigation never enter the history.
   */
  runReplay<T>(apply: () => T): T {
    this.replayDepth += 1;
    try {
      return apply();
    } finally {
      this.replayDepth -= 1;
    }
  }

  /** Replaces the whole history, for example after a fresh daemon connect. */
  reset(next: NavSnapshot): void {
    this.past = [];
    this.future = [];
    this.current = next;
  }
}
