import { describe, expect, it } from "vitest";
import { createStore } from "../src/lib/store";

describe("createStore", () => {
  it("updates state via partial objects and functional updaters", () => {
    const store = createStore({ count: 0, label: "main" });
    let calls = 0;
    const unsub = store.subscribe(() => {
      calls += 1;
    });

    store.set({ count: 2 });
    expect(store.get()).toEqual({ count: 2, label: "main" });

    store.set((s) => ({ count: s.count + 3, label: "branch" }));
    expect(store.get()).toEqual({ count: 5, label: "branch" });
    expect(calls).toBe(2);

    // No-op updates must not wake subscribers
    store.set({});
    store.set({ count: 5 });
    store.set(() => ({}));
    expect(calls).toBe(2);

    unsub();
    store.set({ count: 9 });
    expect(calls).toBe(2);
  });
});
