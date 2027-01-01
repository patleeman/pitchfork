import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import type {
  ApprovalRecord,
  ApprovalStatus,
  BlobHash,
  CanonicalInboxItem,
  ExtensionActionResult,
  ExtensionCommandResult,
  ExtensionManifest,
  ExtensionReloadResult,
  ExtensionViewPayload,
  ExternalRefRecord,
  InboxSnapshot,
  InteractionResponse,
  LedgerEntry,
  LedgerEntryKind,
  ModelInfo,
  OwnerId,
  PitchforkClient,
  PitchforkClientEvent,
  PitchforkProviderStatus,
  PitchforkRpcOutputFrame,
  PitchforkRpcRequest,
  PitchforkSettings,
  PitchforkStatusSnapshot,
  PitchforkThreadDetail,
  PitchforkWikiNodeDetail,
  PitchforkWikiTreeEntry,
  SearchHit,
  SegmentRecord,
  SendMainResult,
  SendThreadResult,
  ThreadFileDiff,
  ThreadRecord,
  ThreadReview,
  ThreadStatus,
  WikiProposalRecord,
  WikiProposalStatus,
} from "@pitchfork/core";
import { isApprovalId, isBlobHash, isProposalId, isThreadId } from "@pitchfork/core";
import { parseActivity } from "./attention-compat.js";
import { parseForkRequest } from "./fork.js";
import { dispatchPage, pageMethods, pagesTransport, snake } from "./pages-api.js";
import { parseLanding, parseRevision, parseSteering } from "./review.js";
import { parseOptionalTurnIds } from "./routes/context.js";

export interface StdioRpcServerOptions {
  readonly input?: Readable;
  readonly output?: Writable;
  /** When true (default), closes `client` when `input` reaches EOF. */
  readonly closeClientOnEnd?: boolean;
}

/**
 * Runs stdio NDJSON RPC (`pitchfork --mode rpc`) over any `PitchforkClient`.
 * Requests arrive one JSON object per line on `input`; responses and live events
 * stream out one JSON object per line on `output`.
 */
export function runStdioRpcServer(
  client: PitchforkClient,
  options: StdioRpcServerOptions = {},
): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const closeOnEnd = options.closeClientOnEnd ?? true;

  const writeFrame = (frame: PitchforkRpcOutputFrame): void => {
    if (!output.writable) return;
    output.write(`${JSON.stringify(frame)}\n`);
  };

  const unsubscribe = client.subscribe((event) => {
    writeFrame({ type: "event", event });
  });

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();

  async function dispatch(req: PitchforkRpcRequest): Promise<unknown> {
    const cmd = req.type;
    const pageMethod = pageMethods.find((key) => snake(key) === cmd);
    if (pageMethod) return dispatchPage(client, pageMethod, req["input"] ?? {});
    switch (cmd) {
      case "get_status":
        return client.status();
      case "get_inbox":
        return client.getInbox!();
      case "client_activity":
        await client.reportClientActivity!(parseActivity(req["activity"] ?? req));
        return { ok: true };
      case "inbox_snooze":
        return {
          item: await client.snoozeInboxItem!(String(req["itemId"]), String(req["deferredUntil"])),
        };
      case "inbox_dismiss":
        return { item: await client.dismissInboxItem!(String(req["itemId"])) };
      case "inbox_resolve":
        return { item: await client.resolveInboxItem!(String(req["itemId"])) };
      case "get_settings":
        return { settings: await client.getSettings() };
      case "update_settings":
        return {
          settings: await client.updateSettings((req["patch"] ?? {}) as Partial<PitchforkSettings>),
        };
      case "list_providers":
        return { providers: await client.providers() };
      case "list_models": {
        const provider = String(req["provider"] ?? "");
        if (!provider) throw new Error("provider is required");
        const refresh = req["refresh"] === true;
        const cwd = typeof req["cwd"] === "string" ? req["cwd"] : undefined;
        const models = await client.listModels(provider, {
          ...(refresh ? { refresh: true } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
        });
        return { provider, models };
      }
      case "read_ledger": {
        const limit = typeof req["limit"] === "number" ? req["limit"] : undefined;
        const beforeSeq = typeof req["beforeSeq"] === "number" ? req["beforeSeq"] : undefined;
        const afterSeq = typeof req["afterSeq"] === "number" ? req["afterSeq"] : undefined;
        const kinds = Array.isArray(req["kinds"]) ? (req["kinds"] as LedgerEntryKind[]) : undefined;
        return client.readLedger({
          ...(limit !== undefined ? { limit } : {}),
          ...(beforeSeq !== undefined ? { beforeSeq } : {}),
          ...(afterSeq !== undefined ? { afterSeq } : {}),
          ...(kinds !== undefined ? { kinds } : {}),
        });
      }
      case "search": {
        const query = String(req["query"] ?? "");
        const scope = (req["scope"] as "all" | "ledger" | "threads" | undefined) ?? "all";
        const limit = typeof req["limit"] === "number" ? req["limit"] : undefined;
        return {
          hits: await client.search(query, { scope, ...(limit !== undefined ? { limit } : {}) }),
        };
      }
      case "send_main": {
        const text = String(req["text"] ?? "");
        const provider = typeof req["provider"] === "string" ? req["provider"] : undefined;
        const hasModel = Object.hasOwn(req, "model");
        const model = hasModel && typeof req["model"] === "string" ? req["model"] : undefined;
        const reasoningLevel =
          typeof req["reasoningLevel"] === "string" ? req["reasoningLevel"] : undefined;
        const replyToEntryId =
          typeof req["replyToEntryId"] === "string" ? req["replyToEntryId"] : undefined;
        const quotedText = typeof req["quotedText"] === "string" ? req["quotedText"] : undefined;
        return client.sendMain(text, {
          ...(req["async"] === true ? { async: true } : {}),
          ...(provider !== undefined ? { provider } : {}),
          ...(hasModel ? { model: model ?? "" } : {}),
          ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
          ...(replyToEntryId !== undefined ? { replyToEntryId } : {}),
          ...(quotedText !== undefined ? { quotedText } : {}),
          ...(Array.isArray(req["attachmentBlobs"])
            ? {
                attachmentBlobs: req["attachmentBlobs"].filter((b): b is BlobHash => isBlobHash(b)),
              }
            : {}),
        });
      }
      case "switch_main":
      case "switch_provider": {
        const ownerId = typeof req["ownerId"] === "string" ? req["ownerId"] : "main";
        const provider = String(req["provider"] ?? "");
        const model = typeof req["model"] === "string" ? req["model"] : undefined;
        if (ownerId === "main") {
          return { segment: await client.switchMain(provider, model) };
        }
        if (!isThreadId(ownerId)) throw new Error(`Invalid ownerId: ${ownerId}`);
        return { segment: await client.switchThread(ownerId, provider, model) };
      }
      case "reset": {
        const ownerId = typeof req["ownerId"] === "string" ? req["ownerId"] : "main";
        if (ownerId === "main") {
          return { segment: await client.resetMain() };
        }
        if (!isThreadId(ownerId)) throw new Error(`Invalid ownerId: ${ownerId}`);
        return { segment: await client.resetThread(ownerId) };
      }
      case "interrupt": {
        const ownerId = typeof req["ownerId"] === "string" ? req["ownerId"] : "main";
        if (ownerId !== "main" && !isThreadId(ownerId)) {
          throw new Error(`Invalid ownerId: ${ownerId}`);
        }
        const turnIds = parseOptionalTurnIds(req);
        return client.interrupt(ownerId, turnIds !== undefined ? { turnIds } : undefined);
      }
      case "list_threads": {
        const statuses = Array.isArray(req["statuses"])
          ? (req["statuses"] as ThreadStatus[])
          : undefined;
        const rawParent = req["parentId"];
        const parentId: OwnerId | undefined =
          rawParent === "main"
            ? "main"
            : typeof rawParent === "string" && isThreadId(rawParent)
              ? rawParent
              : undefined;
        const limit = typeof req["limit"] === "number" ? req["limit"] : undefined;
        return {
          threads: await client.listThreads({
            ...(statuses !== undefined ? { statuses } : {}),
            ...(parentId !== undefined ? { parentId } : {}),
            ...(limit !== undefined ? { limit } : {}),
          }),
        };
      }
      case "read_thread": {
        const threadId = String(req["threadId"] ?? "");
        if (!threadId) throw new Error("threadId is required");
        const detail = (req["detail"] as "summary" | "tools" | "full" | undefined) ?? "tools";
        const fromEvent = typeof req["fromEvent"] === "number" ? req["fromEvent"] : undefined;
        const limit = typeof req["limit"] === "number" ? req["limit"] : undefined;
        const eventId = typeof req["eventId"] === "number" ? req["eventId"] : undefined;
        return client.readThread(threadId, {
          detail,
          ...(fromEvent !== undefined ? { fromEvent } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(eventId !== undefined ? { eventId } : {}),
        });
      }
      case "fork_thread": {
        if (!client.forkThread) throw new Error("Thread forking unavailable");
        return client.forkThread(parseForkRequest(req));
      }
      case "send_thread": {
        const threadId = String(req["threadId"] ?? "");
        if (!isThreadId(threadId)) throw new Error(`Invalid threadId: ${threadId}`);
        const text = String(req["text"] ?? "");
        const provider = typeof req["provider"] === "string" ? req["provider"] : undefined;
        const hasModel = Object.hasOwn(req, "model");
        const model = hasModel && typeof req["model"] === "string" ? req["model"] : undefined;
        const reasoningLevel =
          typeof req["reasoningLevel"] === "string" ? req["reasoningLevel"] : undefined;
        return client.sendThread(threadId, text, {
          async: req["async"] === true,
          ...(provider !== undefined ? { provider } : {}),
          ...(hasModel ? { model: model ?? "" } : {}),
          ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
          ...(Array.isArray(req["attachmentBlobs"])
            ? {
                attachmentBlobs: req["attachmentBlobs"].filter((b): b is BlobHash => isBlobHash(b)),
              }
            : {}),
        });
      }
      case "get_thread_review":
      case "get_thread_file_diff":
      case "steer_thread":
      case "close_interactive_thread":
      case "land_thread":
      case "discard_thread": {
        const threadId = String(req["threadId"] ?? "");
        if (!isThreadId(threadId)) throw new Error(`Invalid threadId: ${threadId}`);
        if (req.type === "get_thread_review") {
          if (!client.getThreadReview) throw new Error("Thread review unavailable");
          return client.getThreadReview(threadId);
        }
        if (req.type === "get_thread_file_diff") {
          if (!client.getThreadFileDiff) throw new Error("Thread diff unavailable");
          return client.getThreadFileDiff(threadId, String(req["filePath"] ?? ""));
        }
        if (req.type === "steer_thread") {
          if (!client.steerThread) throw new Error("Thread steering unavailable");
          const { message, interrupt } = parseSteering(req);
          return client.steerThread(threadId, message, { interrupt });
        }
        if (req.type === "close_interactive_thread") {
          if (!client.closeInteractiveThread) throw new Error("Branch close unavailable");
          const summary = req["summary"];
          if (summary !== undefined && typeof summary !== "string")
            throw new Error("Invalid summary");
          return { thread: await client.closeInteractiveThread(threadId, summary) };
        }
        if (req.type === "land_thread") {
          if (!client.landThread) throw new Error("Thread landing unavailable");
          const { summary, ...opts } = parseLanding(req);
          return { thread: await client.landThread(threadId, summary, opts) };
        }
        const reason = typeof req["reason"] === "string" ? req["reason"] : "Discarded via RPC";
        return { thread: await client.discardThread(threadId, reason, parseRevision(req)) };
      }
      case "list_approvals": {
        const status =
          typeof req["status"] === "string" ? (req["status"] as ApprovalStatus) : undefined;
        return { approvals: await client.listApprovals(status) };
      }
      case "resolve_approval": {
        const approvalId = String(req["approvalId"] ?? "");
        if (!isApprovalId(approvalId)) throw new Error(`Invalid approvalId: ${approvalId}`);
        const response = req["response"] as InteractionResponse;
        return { approval: await client.resolveApproval(approvalId, response) };
      }
      case "wiki_tree":
        return client.wikiTree();
      case "wiki_read": {
        const wikiPath = String(req["path"] ?? "");
        if (!wikiPath) throw new Error("path is required");
        return { node: await client.wikiRead(wikiPath) };
      }
      case "wiki_write": {
        if (!client.wikiWrite) throw new Error("wikiWrite not supported by client");
        const wikiPath = String(req["path"] ?? "");
        const content = typeof req["content"] === "string" ? req["content"] : "";
        const reason = typeof req["reason"] === "string" ? req["reason"] : undefined;
        if (!wikiPath) throw new Error("path is required");
        return client.wikiWrite(wikiPath, content, reason);
      }
      case "upload_blob": {
        if (!client.uploadBlob) throw new Error("uploadBlob not supported by client");
        const contentBase64 = typeof req["contentBase64"] === "string" ? req["contentBase64"] : "";
        const mimeType = typeof req["mimeType"] === "string" ? req["mimeType"] : undefined;
        const filename = typeof req["filename"] === "string" ? req["filename"] : undefined;
        return client.uploadBlob({
          contentBase64,
          ...(mimeType !== undefined ? { mimeType } : {}),
          ...(filename !== undefined ? { filename } : {}),
        });
      }
      case "wiki_proposals": {
        const status =
          typeof req["status"] === "string" ? (req["status"] as WikiProposalStatus) : undefined;
        return { proposals: await client.wikiProposals(status) };
      }
      case "wiki_approve": {
        const proposalId = String(req["proposalId"] ?? "");
        if (!isProposalId(proposalId)) throw new Error(`Invalid proposalId: ${proposalId}`);
        return client.approveWikiProposal(proposalId);
      }
      case "wiki_reject": {
        const proposalId = String(req["proposalId"] ?? "");
        if (!isProposalId(proposalId)) throw new Error(`Invalid proposalId: ${proposalId}`);
        const reason = typeof req["reason"] === "string" ? req["reason"] : "Rejected via RPC";
        return { proposal: await client.rejectWikiProposal(proposalId, reason) };
      }
      case "attach_session": {
        const uri = String(req["uri"] ?? "");
        const provider = String(req["provider"] ?? "");
        const title = String(req["title"] ?? "");
        const summary = typeof req["summary"] === "string" ? req["summary"] : "";
        return client.attachSession({ uri, provider, title, summary });
      }
      case "list_extensions":
        return { extensions: client.listExtensions ? await client.listExtensions() : [] };
      case "get_extension_view": {
        if (!client.getExtensionView) throw new Error("Extensions not supported by client");
        const extensionId = String(req["extensionId"] ?? "");
        const viewId = String(req["viewId"] ?? "");
        return client.getExtensionView(extensionId, viewId);
      }
      case "invoke_extension_action": {
        if (!client.invokeExtensionAction) throw new Error("Extensions not supported by client");
        const extensionId = String(req["extensionId"] ?? "");
        const actionId = String(req["actionId"] ?? "");
        const payload =
          req["payload"] && typeof req["payload"] === "object"
            ? (req["payload"] as Record<string, unknown>)
            : {};
        return client.invokeExtensionAction(extensionId, actionId, payload);
      }
      case "run_extension_command": {
        if (!client.runExtensionCommand) throw new Error("Extensions not supported by client");
        const extensionId = String(req["extensionId"] ?? "");
        const command = String(req["command"] ?? "");
        const args = Array.isArray(req["args"])
          ? req["args"].filter((a): a is string => typeof a === "string")
          : [];
        return client.runExtensionCommand(extensionId, command, args);
      }
      case "reload_extensions": {
        if (!client.reloadExtensions) throw new Error("Extensions reload not supported by client");
        return client.reloadExtensions();
      }
      default:
        throw new Error(`Unknown RPC command: ${cmd}`);
    }
  }

  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let parsed: PitchforkRpcRequest;
    try {
      parsed = JSON.parse(line) as PitchforkRpcRequest;
    } catch (err) {
      writeFrame({
        type: "response",
        command: "parse",
        ok: false,
        error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    const command = typeof parsed.type === "string" ? parsed.type : "unknown";
    const task = dispatch(parsed)
      .then((data) => {
        writeFrame({
          type: "response",
          ...(parsed.id !== undefined ? { id: parsed.id } : {}),
          command,
          ok: true,
          data,
        });
      })
      .catch((err) => {
        writeFrame({
          type: "response",
          ...(parsed.id !== undefined ? { id: parsed.id } : {}),
          command,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });

    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
  });

  return new Promise<void>((resolve) => {
    rl.once("close", () => {
      void Promise.allSettled(Array.from(inFlight)).then(async () => {
        unsubscribe();
        if (closeOnEnd) {
          await client.close();
        }
        resolve();
      });
    });
  });
}

export interface StdioRpcClientOptions {
  readonly input: Readable;
  readonly output: Writable;
  readonly onClose?: () => Promise<void>;
}

/**
 * Typed `PitchforkClient` talking to any `pitchfork --mode rpc` stdio NDJSON transport.
 */
export function createStdioRpcClient(options: StdioRpcClientOptions): PitchforkClient {
  let seq = 0;
  const pending = new Map<
    string,
    { readonly resolve: (val: unknown) => void; readonly reject: (err: Error) => void }
  >();
  const listeners = new Set<(event: PitchforkClientEvent) => void>();

  const rl = readline.createInterface({ input: options.input, crlfDelay: Infinity });
  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line.startsWith("{")) return;
    let frame: PitchforkRpcOutputFrame;
    try {
      frame = JSON.parse(line) as PitchforkRpcOutputFrame;
    } catch {
      return;
    }
    if (frame.type === "event") {
      for (const listener of listeners) {
        try {
          listener(frame.event);
        } catch {
          // isolate listener errors
        }
      }
      return;
    }
    if (frame.type === "response" && frame.id !== undefined) {
      const waiter = pending.get(String(frame.id));
      if (!waiter) return;
      pending.delete(String(frame.id));
      if (frame.ok) {
        waiter.resolve(frame.data);
      } else {
        waiter.reject(new Error(frame.error ?? `RPC error on ${frame.command}`));
      }
    }
  });

  rl.on("close", () => {
    for (const [, waiter] of pending) {
      waiter.reject(new Error("RPC stream closed"));
    }
    pending.clear();
  });

  function call<T>(type: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = `rpc_${++seq}`;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      options.output.write(`${JSON.stringify({ id, type, ...params })}\n`);
    });
  }

  return {
    ...pagesTransport((method, input) => call(snake(method), { input })),
    status: () => call<PitchforkStatusSnapshot>("get_status"),
    getInbox: () => call<InboxSnapshot>("get_inbox"),
    reportClientActivity: async (activity) => {
      await call("client_activity", { activity: parseActivity(activity) });
    },
    snoozeInboxItem: async (itemId, deferredUntil) =>
      (await call<{ item: CanonicalInboxItem }>("inbox_snooze", { itemId, deferredUntil })).item,
    dismissInboxItem: async (itemId) =>
      (await call<{ item: CanonicalInboxItem }>("inbox_dismiss", { itemId })).item,
    resolveInboxItem: async (itemId) =>
      (await call<{ item: CanonicalInboxItem }>("inbox_resolve", { itemId })).item,
    getSettings: async () => (await call<{ settings: PitchforkSettings }>("get_settings")).settings,
    updateSettings: async (patch) =>
      (await call<{ settings: PitchforkSettings }>("update_settings", { patch })).settings,
    providers: async () =>
      (await call<{ providers: PitchforkProviderStatus[] }>("list_providers")).providers,
    listModels: async (provider, opts) =>
      (
        await call<{ models: ModelInfo[] }>("list_models", {
          provider,
          ...(opts?.refresh ? { refresh: true } : {}),
          ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
        })
      ).models,
    readLedger: (opts) =>
      call<{ entries: LedgerEntry[]; latestSeq: number }>("read_ledger", { ...(opts ?? {}) }),
    search: async (query, opts) =>
      (await call<{ hits: SearchHit[] }>("search", { query, ...(opts ?? {}) })).hits,
    sendMain: (text, opts) =>
      call<SendMainResult>("send_main", {
        text,
        ...(opts ?? {}),
      }),
    switchMain: async (provider, model) =>
      (
        await call<{ segment: SegmentRecord }>("switch_provider", {
          ownerId: "main",
          provider,
          ...(model !== undefined ? { model } : {}),
        })
      ).segment,
    resetMain: async () =>
      (await call<{ segment: SegmentRecord }>("reset", { ownerId: "main" })).segment,
    interrupt: (ownerId = "main") => call<{ interrupted: boolean }>("interrupt", { ownerId }),
    listThreads: async (opts) =>
      (await call<{ threads: ThreadRecord[] }>("list_threads", { ...(opts ?? {}) })).threads,
    readThread: (threadId, opts) =>
      call<PitchforkThreadDetail>("read_thread", { threadId, ...(opts ?? {}) }),
    forkThread: (input) => call<ThreadRecord>("fork_thread", { ...input }),
    sendThread: (threadId, text, opts) =>
      call<SendThreadResult>("send_thread", {
        threadId,
        text,
        ...(opts ?? {}),
      }),
    switchThread: async (threadId, provider, model) =>
      (
        await call<{ segment: SegmentRecord }>("switch_provider", {
          ownerId: threadId,
          provider,
          ...(model !== undefined ? { model } : {}),
        })
      ).segment,
    resetThread: async (threadId) =>
      (await call<{ segment: SegmentRecord }>("reset", { ownerId: threadId })).segment,
    getThreadReview: (threadId) => call<ThreadReview>("get_thread_review", { threadId }),
    getThreadFileDiff: (threadId, filePath) =>
      call<ThreadFileDiff>("get_thread_file_diff", { threadId, filePath }),
    steerThread: (threadId, message, opts) =>
      call<{ steered: boolean }>("steer_thread", { threadId, message, ...opts }),
    closeInteractiveThread: async (threadId, summary) =>
      (await call<{ thread: ThreadRecord }>("close_interactive_thread", { threadId, summary }))
        .thread,
    landThread: async (threadId, summary, opts) =>
      (await call<{ thread: ThreadRecord }>("land_thread", { threadId, summary, ...opts })).thread,
    discardThread: async (threadId, reason, opts) =>
      (await call<{ thread: ThreadRecord }>("discard_thread", { threadId, reason, ...opts }))
        .thread,
    listApprovals: async (status) =>
      (await call<{ approvals: ApprovalRecord[] }>("list_approvals", status ? { status } : {}))
        .approvals,
    resolveApproval: async (approvalId, response) =>
      (await call<{ approval: ApprovalRecord }>("resolve_approval", { approvalId, response }))
        .approval,
    wikiTree: () => call<{ wikiCommit: string; entries: PitchforkWikiTreeEntry[] }>("wiki_tree"),
    wikiRead: async (wikiPath) =>
      (await call<{ node: PitchforkWikiNodeDetail }>("wiki_read", { path: wikiPath })).node,
    wikiWrite: (wikiPath, content, reason) =>
      call<{ gitCommit: string; node: PitchforkWikiNodeDetail }>("wiki_write", {
        path: wikiPath,
        content,
        ...(reason !== undefined ? { reason } : {}),
      }),
    uploadBlob: (input) =>
      call<{ hash: BlobHash; sizeBytes: number; path: string }>("upload_blob", input),
    wikiProposals: async (status) =>
      (await call<{ proposals: WikiProposalRecord[] }>("wiki_proposals", status ? { status } : {}))
        .proposals,
    approveWikiProposal: (proposalId) =>
      call<{ proposal: WikiProposalRecord; gitCommit: string }>("wiki_approve", { proposalId }),
    rejectWikiProposal: async (proposalId, reason) =>
      (await call<{ proposal: WikiProposalRecord }>("wiki_reject", { proposalId, reason }))
        .proposal,
    attachSession: (input) =>
      call<{ entry: LedgerEntry; externalRef: ExternalRefRecord }>("attach_session", input),
    listExtensions: async () =>
      (await call<{ extensions: ExtensionManifest[] }>("list_extensions")).extensions,
    getExtensionView: (extensionId, viewId) =>
      call<ExtensionViewPayload>("get_extension_view", { extensionId, viewId }),
    invokeExtensionAction: (extensionId, actionId, payload) =>
      call<ExtensionActionResult>("invoke_extension_action", {
        extensionId,
        actionId,
        ...(payload !== undefined ? { payload } : {}),
      }),
    runExtensionCommand: (extensionId, command, args) =>
      call<ExtensionCommandResult>("run_extension_command", {
        extensionId,
        command,
        ...(args !== undefined ? { args } : {}),
      }),
    reloadExtensions: () => call<ExtensionReloadResult>("reload_extensions"),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      rl.close();
      listeners.clear();
      if (options.onClose) {
        await options.onClose();
      }
    },
  };
}

/**
 * Convenience helper for external Node/Electron apps: spawns `pitchfork --mode rpc` as a child process
 * and returns a typed `PitchforkClient` speaking stdio NDJSON.
 */
export function spawnPitchforkRpcClient(
  options: {
    readonly command?: string;
    readonly args?: readonly string[];
    readonly cwd?: string;
    readonly env?: NodeJS.ProcessEnv;
  } = {},
): { readonly client: PitchforkClient; readonly process: ChildProcess } {
  const command = options.command ?? "fk";
  const args = options.args ?? ["--mode", "rpc"];
  const proc = spawn(command, [...args], {
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (!proc.stdin || !proc.stdout) {
    throw new Error("Failed to open stdio pipes for pitchfork RPC child process");
  }
  const client = createStdioRpcClient({
    input: proc.stdout,
    output: proc.stdin,
    onClose: async () => {
      try {
        proc.stdin?.end();
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    },
  });
  return { client, process: proc };
}
