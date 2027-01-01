import { expect, it, vi } from "vitest";
import { dispatchPage, pageMethods, pagesTransport, snake } from "../src/pages-api.js";

it("rejects invalid and forged page requests before reaching storage", () => {
  const send = vi.fn();
  const client = pagesTransport(send);
  for (const [method, input] of [
    ["close", {}],
    ["constructor", {}],
    ["pagesRead", { id: "pg_1", path: "one.md" }],
    ["pagesRead", {}],
    ["pagesCreate", { title: "Title", body: "", threadId: "main" }],
    ["pagesList", { kind: "unknown" }],
    ["pagesList", { limit: 1.5 }],
    ["pagesCommentAdd", { pageId: "pg_1", body: "note", lineHint: 0 }],
    ["pagesPin", { id: "pg_1", pinned: "false" }],
    ["pagesEdit", { id: "pg_1", body: "new" }],
    ["pagesEdit", { id: "pg_1", expectedRev: "rev", edits: [{ target: "a" }] }],
    [
      "pagesEdit",
      { id: "pg_1", expectedRev: "rev", body: "", edits: [{ target: "a", replacement: "" }] },
    ],
  ] as const) {
    expect(() => dispatchPage(client, method, input)).toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});

it("maps each page method to its own wire name and preserves false and empty replacements", async () => {
  const send = vi.fn(async () => ({}));
  const client = pagesTransport(send);
  expect(new Set(pageMethods.map(snake)).size).toBe(pageMethods.length);
  const edits = [{ target: "erase", replacement: "" }];
  await dispatchPage(
    client,
    "pagesEdit",
    {
      id: "pg_1",
      expected_rev: "rev",
      pinned: false,
      move_to_folder: "",
      edits,
    },
    true,
  );
  expect(send).toHaveBeenCalledWith("pagesEdit", {
    id: "pg_1",
    expectedRev: "rev",
    pinned: false,
    moveToFolder: "",
    edits,
  });
  await dispatchPage(client, "pagesArchive", { id: "pg_1" }, true);
  expect(send).toHaveBeenCalledWith("pagesArchive", { id: "pg_1", archived: true });
  await client.pagesList();
  expect(send).toHaveBeenCalledWith("pagesList", {});
});
