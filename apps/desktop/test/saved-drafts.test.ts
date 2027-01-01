import { describe, expect, it } from "vitest";
import {
  addSavedDraftItem,
  formatSavedDraftPayload,
  readSavedDrafts,
  removeSavedDraftItem,
  resolveReplyTargetOnEditDraft,
  SAVED_DRAFTS_STORAGE_PREFIX,
  saveDraftToStorage,
  savedDraftsKeyForOwner,
  writeSavedDrafts,
} from "../src/lib/saved-drafts";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

describe("saved held drafts persistence", () => {
  it("namespaces keys per owner and isolates Main from Branches", () => {
    expect(savedDraftsKeyForOwner("main")).toBe(`${SAVED_DRAFTS_STORAGE_PREFIX}:main`);
    expect(savedDraftsKeyForOwner("thr_1")).toBe(`${SAVED_DRAFTS_STORAGE_PREFIX}:thr_1`);
    expect(savedDraftsKeyForOwner("")).toBe(`${SAVED_DRAFTS_STORAGE_PREFIX}:main`);

    const storage = createMemoryStorage();
    const main = addSavedDraftItem([], { text: "Main held draft" }).items;
    const branch = addSavedDraftItem([], { text: "Branch held draft" }).items;
    writeSavedDrafts("main", main, storage);
    writeSavedDrafts("thr_1", branch, storage);

    expect(readSavedDrafts("main", storage).map((d) => d.text)).toEqual(["Main held draft"]);
    expect(readSavedDrafts("thr_1", storage).map((d) => d.text)).toEqual(["Branch held draft"]);
  });

  it("preserves attachments and replyTo targets across reload", () => {
    const storage = createMemoryStorage();
    const { items, added } = addSavedDraftItem([], {
      text: "Check this screenshot later",
      attachments: [
        {
          hash: "sha256:abc",
          filename: "screenshot-window.png",
          mimeType: "image/png",
          sizeBytes: 1234,
        },
      ],
      replyTo: { entryId: "ent_9", seq: 9, snippet: "Quoted line" },
      now: "2026-12-31T12:00:00.000Z",
    });
    expect(added).not.toBeNull();
    writeSavedDrafts("main", items, storage);

    const restored = readSavedDrafts("main", storage);
    expect(restored).toHaveLength(1);
    expect(restored[0]?.text).toBe("Check this screenshot later");
    expect(restored[0]?.attachments).toEqual([
      {
        hash: "sha256:abc",
        filename: "screenshot-window.png",
        mimeType: "image/png",
        sizeBytes: 1234,
      },
    ]);
    expect(restored[0]?.replyTo).toEqual({ entryId: "ent_9", seq: 9, snippet: "Quoted line" });
  });

  it("allows attachment-only saved drafts and removes empty storage cleanly", () => {
    const storage = createMemoryStorage();
    const res = addSavedDraftItem([], {
      text: "   ",
      attachments: [
        {
          hash: "sha256:img1",
          filename: "screen.png",
          mimeType: "image/png",
          sizeBytes: 99,
        },
      ],
    });
    expect(res.added).not.toBeNull();
    const added = res.added;
    if (!added) throw new Error("expected added draft");
    expect(formatSavedDraftPayload(added)).toBe("[Attached: screen.png]");

    expect(writeSavedDrafts("main", res.items, storage)).toEqual({ ok: true });
    const emptied = removeSavedDraftItem(res.items, added.id);
    expect(writeSavedDrafts("main", emptied, storage)).toEqual({ ok: true });
    expect(storage.getItem(savedDraftsKeyForOwner("main"))).toBeNull();
  });

  it("returns ok:false without clearing draft input when storage write throws", () => {
    const throwing: Storage = {
      get length() {
        return 0;
      },
      clear: () => {
        throw new Error("QuotaExceededError");
      },
      key: () => null,
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const failed = saveDraftToStorage("main", [], { text: "Keep me in composer" }, throwing);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.error).toContain("QuotaExceededError");
      expect(failed.empty).toBeUndefined();
    }

    const noStorage = saveDraftToStorage("main", [], { text: "Keep me too" }, null);
    expect(noStorage.ok).toBe(false);
  });

  it("restores a saved draft's replyTo target even when another reply is already active", () => {
    const existing = { entryId: "ent_1", seq: 1, snippet: "Earlier quote" };
    const draftReply = { entryId: "ent_9", seq: 9, snippet: "Saved quote" };

    expect(resolveReplyTargetOnEditDraft(existing, draftReply)).toEqual({
      nextReply: draftReply,
      replacedExisting: true,
    });
    expect(resolveReplyTargetOnEditDraft(null, draftReply)).toEqual({
      nextReply: draftReply,
      replacedExisting: false,
    });
    expect(resolveReplyTargetOnEditDraft(existing, existing)).toEqual({
      nextReply: existing,
      replacedExisting: false,
    });
    expect(resolveReplyTargetOnEditDraft(existing, null)).toEqual({
      nextReply: existing,
      replacedExisting: false,
    });
  });

  it("ignores empty drafts and malformed JSON safely", () => {
    const empty = addSavedDraftItem([], { text: "   " });
    expect(empty.added).toBeNull();
    expect(empty.items).toEqual([]);

    const storage = createMemoryStorage();
    storage.setItem(savedDraftsKeyForOwner("main"), "{bad json");
    expect(readSavedDrafts("main", storage)).toEqual([]);
  });
});
