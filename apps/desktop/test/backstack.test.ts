import { describe, expect, it } from "vitest";
import { type JumpBackEntry, popBackstack, pushBackstack } from "../src/lib/backstack";

describe("scroll backstack helper", () => {
  it("pushes and pops entries in LIFO order", () => {
    let stack: JumpBackEntry[] = [];
    stack = pushBackstack(stack, { scrollTop: 420, label: "Quote", at: 1 });
    stack = pushBackstack(stack, { scrollTop: 1200, label: "Status", at: 2 });

    expect(stack).toHaveLength(2);
    const firstPop = popBackstack(stack);
    expect(firstPop.entry?.label).toBe("Status");
    expect(firstPop.entry?.scrollTop).toBe(1200);

    const secondPop = popBackstack(firstPop.rest);
    expect(secondPop.entry?.label).toBe("Quote");
    expect(secondPop.rest).toHaveLength(0);

    const emptyPop = popBackstack(secondPop.rest);
    expect(emptyPop.entry).toBeNull();
    expect(emptyPop.rest).toEqual([]);
  });

  it("deduplicates near-identical consecutive scroll origins and enforces maxDepth", () => {
    let stack: JumpBackEntry[] = [];
    stack = pushBackstack(stack, { scrollTop: 500, label: "Quote", at: 1 }, 3);
    stack = pushBackstack(stack, { scrollTop: 510, label: "Quote", at: 2 }, 3);
    expect(stack).toHaveLength(1);
    expect(stack[0]?.scrollTop).toBe(510);

    stack = pushBackstack(stack, { scrollTop: 900, label: "Find", at: 3 }, 3);
    stack = pushBackstack(stack, { scrollTop: 1500, label: "Topics", at: 4 }, 3);
    stack = pushBackstack(stack, { scrollTop: 2200, label: "Date", at: 5 }, 3);
    expect(stack).toHaveLength(3);
    expect(stack.map((e) => e.label)).toEqual(["Find", "Topics", "Date"]);
  });
});
