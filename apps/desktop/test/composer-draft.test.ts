// Unit tests for unsent composer draft persistence (localStorage-backed).
// Runs in the node vitest environment, so a minimal in-memory Storage stands
// in for the browser's localStorage; the helpers also accept an injected
// storage for exactly this reason.
import { describe, expect, it } from "vitest";
import {
  appendComposerDraft,
  clearDraft,
  DRAFT_STORAGE_PREFIX,
  draftKeyForOwner,
  readDraft,
  readReplyTargetDraft,
  replyTargetDraftKey,
  threadDraftKey,
  writeDraft,
  writeReplyTargetDraft,
} from "../src/components/Composer";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

function createThrowingStorage(): Storage {
  const boom = () => {
    throw new Error("storage unavailable");
  };
  return {
    get length() {
      return 0;
    },
    clear: boom,
    key: boom,
    getItem: boom,
    setItem: boom,
    removeItem: boom,
  };
}

describe("draft storage keys", () => {
  it("namespaces owner and thread drafts under pitchfork:draft", () => {
    expect(draftKeyForOwner("main")).toBe(`${DRAFT_STORAGE_PREFIX}:main`);
    expect(draftKeyForOwner("thr_123")).toBe(`${DRAFT_STORAGE_PREFIX}:thr_123`);
    expect(threadDraftKey("thr_123")).toBe(`${DRAFT_STORAGE_PREFIX}:thread:thr_123`);
    expect(replyTargetDraftKey).toBe(`${DRAFT_STORAGE_PREFIX}:reply-target`);
  });

  it("falls back to main for empty owner keys", () => {
    expect(draftKeyForOwner("")).toBe(`${DRAFT_STORAGE_PREFIX}:main`);
  });

  it("isolates Main drafts from per-thread drafts", () => {
    const storage = createMemoryStorage();
    writeDraft(draftKeyForOwner("main"), "main draft", storage);
    writeDraft(threadDraftKey("thr_9"), "thread draft", storage);
    expect(readDraft(draftKeyForOwner("main"), storage)).toBe("main draft");
    expect(readDraft(threadDraftKey("thr_9"), storage)).toBe("thread draft");
    // Clearing one never touches the other.
    clearDraft(draftKeyForOwner("main"), storage);
    expect(readDraft(draftKeyForOwner("main"), storage)).toBe("");
    expect(readDraft(threadDraftKey("thr_9"), storage)).toBe("thread draft");
  });
});

describe("draft save & restore", () => {
  it("restores a saved draft across a simulated remount", () => {
    const storage = createMemoryStorage();
    // First session: user types a multi-line draft, then the app closes.
    writeDraft(draftKeyForOwner("main"), "line one\nline two", storage);
    // Second session: a fresh mount reads the same storage back.
    expect(readDraft(draftKeyForOwner("main"), storage)).toBe("line one\nline two");
  });

  it("returns an empty draft when nothing was ever saved", () => {
    const storage = createMemoryStorage();
    expect(readDraft(draftKeyForOwner("main"), storage)).toBe("");
  });

  it("removes the key cleanly when the draft becomes empty", () => {
    const storage = createMemoryStorage();
    writeDraft(draftKeyForOwner("main"), "mid-typing", storage);
    expect(storage.getItem(draftKeyForOwner("main"))).toBe("mid-typing");
    // Simulates the send/clear path emptying the input.
    writeDraft(draftKeyForOwner("main"), "", storage);
    expect(storage.getItem(draftKeyForOwner("main"))).toBeNull();
    expect(readDraft(draftKeyForOwner("main"), storage)).toBe("");
  });

  it("clears a draft key explicitly", () => {
    const storage = createMemoryStorage();
    writeDraft(threadDraftKey("thr_4"), "steer text", storage);
    clearDraft(threadDraftKey("thr_4"), storage);
    expect(storage.getItem(threadDraftKey("thr_4"))).toBeNull();
  });
});

describe("quote-reply target persistence", () => {
  it("round-trips a reply target as simple JSON", () => {
    const storage = createMemoryStorage();
    const target = { entryId: "entry-1", seq: 42, snippet: "quoted text" };
    writeReplyTargetDraft(target, storage);
    expect(readReplyTargetDraft(storage)).toEqual(target);
  });

  it("clears the stored target when null", () => {
    const storage = createMemoryStorage();
    writeReplyTargetDraft({ entryId: "e", snippet: "s" }, storage);
    writeReplyTargetDraft(null, storage);
    expect(storage.getItem(replyTargetDraftKey)).toBeNull();
    expect(readReplyTargetDraft(storage)).toBeNull();
  });

  it("ignores malformed or schema-breaking stored JSON", () => {
    const storage = createMemoryStorage();
    storage.setItem(replyTargetDraftKey, "{not json");
    expect(readReplyTargetDraft(storage)).toBeNull();
    storage.setItem(replyTargetDraftKey, JSON.stringify({ snippet: "missing entryId" }));
    expect(readReplyTargetDraft(storage)).toBeNull();
  });
});

describe("storage-unavailable fallbacks", () => {
  it("reads return empty and writes never throw when storage throws", () => {
    const storage = createThrowingStorage();
    expect(() => readDraft(draftKeyForOwner("main"), storage)).not.toThrow();
    expect(readDraft(draftKeyForOwner("main"), storage)).toBe("");
    expect(() => writeDraft(draftKeyForOwner("main"), "text", storage)).not.toThrow();
    expect(() => clearDraft(draftKeyForOwner("main"), storage)).not.toThrow();
    expect(() => writeReplyTargetDraft({ entryId: "e", snippet: "s" }, storage)).not.toThrow();
    expect(() => readReplyTargetDraft(storage)).not.toThrow();
    expect(readReplyTargetDraft(storage)).toBeNull();
  });

  it("is safe when localStorage is entirely unavailable (node/SSR)", () => {
    // The node vitest environment has no localStorage at all; the default
    // safeStorage() path must degrade silently.
    expect(() => readDraft(draftKeyForOwner("main"))).not.toThrow();
    expect(readDraft(draftKeyForOwner("main"))).toBe("");
    expect(() => writeDraft(draftKeyForOwner("main"), "text")).not.toThrow();
    expect(() => clearDraft(draftKeyForOwner("main"))).not.toThrow();
    expect(() => writeReplyTargetDraft(null)).not.toThrow();
    expect(readReplyTargetDraft()).toBeNull();
  });
});

describe("appendComposerDraft", () => {
  it("trims trailing whitespace by default and preserves it when requested for Tell Main", () => {
    expect(appendComposerDraft("", "  check logs  ")).toBe("check logs");
    expect(appendComposerDraft("existing", "next")).toBe("existing\nnext");
    expect(appendComposerDraft("", 'About worker "Fix tests": ', true)).toBe(
      'About worker "Fix tests": ',
    );
    expect(appendComposerDraft("existing", 'About worker "Fix tests": ', true)).toBe(
      'existing\nAbout worker "Fix tests": ',
    );
  });
});
