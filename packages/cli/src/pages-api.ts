import { PAGE_KINDS, type PagesClient } from "@pitchfork/core";

type Method = keyof PagesClient;
type Field = {
  type: "string" | "integer" | "boolean" | "array";
  enum?: readonly string[];
  minimum?: number;
  items?: object;
};
const str: Field = { type: "string" };
const bool: Field = { type: "boolean" };
const integer: Field = { type: "integer", minimum: 1 };
const kind: Field = { ...str, enum: PAGE_KINDS };
const edits: Field = {
  type: "array",
  items: {
    type: "object",
    properties: { target: str, replacement: str },
    required: ["target", "replacement"],
    additionalProperties: false,
  },
};

type Input<M extends Method> = NonNullable<Parameters<PagesClient[M]>[0]>;
interface Operation<M extends Method> {
  fields: Record<keyof Input<M>, Field>;
  required: Array<keyof Input<M> & string>;
  tool?: string;
}

export const operations: { [M in Method]: Operation<M> } = {
  pagesList: {
    fields: {
      query: str,
      kind,
      folder: str,
      threadId: str,
      rootThreadId: str,
      status: { ...str, enum: ["active", "archived"] },
      pinned: bool,
      limit: integer,
    },
    required: [],
    tool: "Search Markdown pages by text, folder, or provenance.",
  },
  pagesRead: {
    fields: { id: str, path: str },
    required: [],
    tool: "Read a page by ID or relative path, including its revision and open comments.",
  },
  pagesCreate: {
    fields: { title: str, body: str, kind, folder: str, slug: str, pinned: bool, topicId: str },
    required: ["title", "body"],
    tool: "Create a Markdown page owned by this thread.",
  },
  pagesEdit: {
    fields: {
      id: str,
      expectedRev: str,
      body: str,
      edits,
      title: str,
      kind,
      pinned: bool,
      moveToFolder: str,
    },
    required: ["id", "expectedRev"],
    tool: "Edit metadata or replace the body or exact targets. Use the revision from pages_read.",
  },
  pagesArchive: {
    fields: { id: str, archived: bool },
    required: ["id"],
    tool: "Archive a page or set archived to false to reopen it.",
  },
  pagesComments: {
    fields: {
      pageId: str,
      status: { ...str, enum: ["draft", "open", "resolved"] },
      state: { ...str, enum: ["draft", "open", "resolved"] },
    },
    required: ["pageId"],
    tool: "List comments on a page.",
  },
  pagesCommentAdd: {
    fields: {
      pageId: str,
      body: str,
      sectionHeading: str,
      quote: str,
      quotePrefix: str,
      quoteSuffix: str,
      lineHint: integer,
      state: { ...str, enum: ["draft", "open"] },
    },
    required: ["pageId", "body"],
    tool: "Add a comment with an optional anchor in the Markdown body.",
  },
  pagesCommentUpdate: {
    fields: {
      pageId: str,
      commentId: str,
      body: str,
      state: { ...str, enum: ["draft", "open", "resolved"] },
      sectionHeading: str,
      quote: str,
      quotePrefix: str,
      quoteSuffix: str,
      lineHint: integer,
    },
    required: ["pageId", "commentId"],
  },
  pagesCommentDelete: {
    fields: { pageId: str, commentId: str },
    required: ["pageId", "commentId"],
  },
  pagesCommentReply: {
    fields: { pageId: str, commentId: str, body: str },
    required: ["pageId", "commentId", "body"],
    tool: "Reply to an existing comment thread on a page.",
  },
  pagesCommentResolve: {
    fields: { pageId: str, commentId: str, resolutionNote: str },
    required: ["pageId", "commentId"],
    tool: "Resolve an open page comment.",
  },
  pagesPin: { fields: { id: str, pinned: bool }, required: ["id", "pinned"] },
  pagesSync: { fields: { id: str }, required: ["id"] },
  pagesRevisions: { fields: { id: str }, required: ["id"] },
  pagesDiff: { fields: { id: str, fromSha: str, toSha: str }, required: ["id"] },
  pagesRestore: { fields: { id: str, sha: str }, required: ["id", "sha"] },
  pagesSendToAgent: { fields: { pageId: str }, required: ["pageId"] },
};

export function snake(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => "_" + letter.toLowerCase());
}

export const pageMethods = Object.keys(operations) as Method[];

export function pagesTransport(
  call: (method: Method, input: object) => Promise<unknown>,
): PagesClient {
  return Object.fromEntries(
    pageMethods.map((method) => [method, (input: object = {}) => call(method, input)]),
  ) as unknown as PagesClient;
}

function normalizeEdit(
  edit: unknown,
): { readonly target: string; readonly replacement: string } | null {
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) return null;
  const record = edit as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2) return null;
  const pairs: readonly [string, string][] = [
    ["target", "replacement"],
    ["oldText", "newText"],
    ["old_text", "new_text"],
  ];
  for (const [oldKey, newKey] of pairs) {
    if (Object.hasOwn(record, oldKey) && Object.hasOwn(record, newKey)) {
      const target = record[oldKey];
      const replacement = record[newKey];
      if (typeof target === "string" && target.length > 0 && typeof replacement === "string") {
        return { target, replacement };
      }
      return null;
    }
  }
  return null;
}

function valid(field: Field, value: unknown): boolean {
  switch (field.type) {
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string" && (!field.enum || field.enum.includes(value));
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
    case "array":
      return (
        Array.isArray(value) && value.length > 0 && value.every((e) => normalizeEdit(e) !== null)
      );
  }
}

export function dispatchPage(
  client: PagesClient,
  name: string,
  raw: unknown,
  mcp = false,
): Promise<unknown> {
  const method = pageMethods.find((key) => key === name);
  if (!method || !raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("Invalid pages request");
  const { required } = operations[method];
  const fields: Record<string, Field> = operations[method].fields;
  const input: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const field = Object.keys(fields).find((k) => (mcp ? snake(k) : k) === key);
    if (!field || !valid(fields[field]!, value)) throw new Error(`Invalid ${key}`);
    input[field] =
      field === "edits" && Array.isArray(value) ? value.map((e) => normalizeEdit(e)!) : value;
  }
  for (const key of required) {
    if (!(key in input) || (key !== "body" && input[key] === "")) {
      throw new Error(`Missing ${mcp ? snake(key) : key}`);
    }
  }
  if (method === "pagesRead" && Boolean(input.id) === Boolean(input.path))
    throw new Error("Specify id or path");
  if (method === "pagesEdit" && "body" in input && "edits" in input)
    throw new Error("Specify body or edits");
  if (method === "pagesArchive") input.archived ??= true;
  // Only the allowlisted method and its checked fields reach the typed client.
  const invoke = client[method] as (value: Record<string, unknown>) => Promise<unknown>;
  return invoke.call(client, input);
}
