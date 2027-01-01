import { describe, expect, it } from "vitest";
import {
  NAV_HISTORY_LIMIT,
  NavHistory,
  type NavSnapshot,
  sameNavSnapshot,
} from "../src/lib/nav-history";

function snap(over: Partial<NavSnapshot> = {}): NavSnapshot {
  return {
    branchId: null,
    topicFilter: null,
    activeTabId: "tab1",
    activeTabKind: "status",
    activeArtifactId: null,
    activeWikiPath: null,
    ...over,
  };
}

describe("NavHistory", () => {
  it("starts empty: no back, no forward, null steps", () => {
    const h = new NavHistory(snap());
    expect(h.canGoBack).toBe(false);
    expect(h.canGoForward).toBe(false);
    expect(h.depth).toBe(0);
    expect(h.back()).toBeNull();
    expect(h.forward()).toBeNull();
  });

  it("skips identical adjacent states and records distinct transitions", () => {
    const h = new NavHistory(snap());
    expect(h.push(snap())).toBe(false);
    expect(h.depth).toBe(0);
    expect(h.push(snap({ activeTabKind: "wiki" }))).toBe(true);
    expect(h.depth).toBe(1);
    expect(h.canGoBack).toBe(true);
    expect(h.snapshot.activeTabKind).toBe("wiki");
  });

  it("walks back and forward through recorded places", () => {
    const h = new NavHistory(snap());
    const inBranch = snap({ branchId: "thr_1" });
    const inWiki = snap({
      activeTabKind: "wiki",
      activeArtifactId: "/root.md",
      activeWikiPath: "/root.md",
    });
    h.push(inBranch);
    h.push(inWiki);
    expect(h.depth).toBe(2);

    expect(h.back()).toEqual(inBranch);
    expect(h.canGoForward).toBe(true);
    expect(h.back()).toEqual(snap());
    expect(h.canGoBack).toBe(false);
    expect(h.back()).toBeNull();

    expect(h.forward()).toEqual(inBranch);
    expect(h.forward()).toEqual(inWiki);
    expect(h.forward()).toBeNull();
    expect(h.canGoForward).toBe(false);
  });

  it("a fresh push clears the forward stack", () => {
    const h = new NavHistory(snap());
    h.push(snap({ branchId: "thr_1" }));
    h.push(snap({ branchId: "thr_2" }));
    h.back();
    expect(h.canGoForward).toBe(true);
    h.push(snap({ branchId: "thr_3" }));
    expect(h.canGoForward).toBe(false);
  });

  it("ignores pushes while replaying back/forward", () => {
    const h = new NavHistory(snap());
    h.push(snap({ branchId: "thr_1" }));
    h.runReplay(() => {
      expect(h.isReplaying()).toBe(true);
      expect(h.push(snap({ branchId: "thr_2" }))).toBe(false);
      expect(h.depth).toBe(1);
    });
    expect(h.isReplaying()).toBe(false);
    // Recording resumes after the replay ends.
    expect(h.push(snap({ branchId: "thr_3" }))).toBe(true);
  });

  it("bounds the back stack at the configured limit", () => {
    const h = new NavHistory(snap(), 5);
    for (let i = 1; i <= 10; i++) h.push(snap({ branchId: `thr_${i}` }));
    expect(h.depth).toBe(5);
    let steps = 0;
    let oldest: NavSnapshot | null = null;
    while (h.back()) {
      steps += 1;
      oldest = h.snapshot;
    }
    expect(steps).toBe(5);
    // With limit 5, the five oldest kept places are thr_5..thr_9 before the
    // current thr_10, so the deepest back step lands on thr_5.
    expect(oldest?.branchId).toBe("thr_5");
  });

  it("uses the 100-entry default limit", () => {
    const h = new NavHistory(snap());
    for (let i = 1; i <= 150; i++) h.push(snap({ branchId: `thr_${i}` }));
    expect(h.depth).toBe(NAV_HISTORY_LIMIT);
    expect(NAV_HISTORY_LIMIT).toBe(100);
  });

  it("reset replaces the whole history", () => {
    const h = new NavHistory(snap());
    h.push(snap({ branchId: "thr_1" }));
    h.reset(snap({ branchId: "thr_2" }));
    expect(h.canGoBack).toBe(false);
    expect(h.canGoForward).toBe(false);
    expect(h.snapshot.branchId).toBe("thr_2");
  });

  it("sameNavSnapshot compares every field", () => {
    const base = snap();
    expect(sameNavSnapshot(base, snap())).toBe(true);
    expect(sameNavSnapshot(base, snap({ topicFilter: "top_1" }))).toBe(false);
    expect(sameNavSnapshot(base, snap({ activeTabId: "tab2" }))).toBe(false);
    expect(sameNavSnapshot(base, snap({ activeArtifactId: "pg_1" }))).toBe(false);
    expect(sameNavSnapshot(base, snap({ activeWikiPath: "/root.md" }))).toBe(false);
    expect(sameNavSnapshot(base, snap({ branchId: "thr_9" }))).toBe(false);
  });
});
