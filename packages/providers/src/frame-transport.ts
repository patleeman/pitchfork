import type { Readable, Writable } from "node:stream";
import type {
  ActiveSegment,
  CanonicalEvent,
  HealthStatus,
  InteractionResponse,
  ModelInfo,
  ProviderAdapter,
  ProviderCapabilities,
  SegmentConfig,
  SegmentRecord,
  SteerInput,
  StopIntent,
  TurnInput,
} from "@pitchfork/core";
import { AsyncEventQueue, attachLineReader } from "./helpers.js";

/**
 * Minimal bidirectional JSON-frame transport shared by local stdio plugins,
 * on-demand SSH runners (`ssh remote-host fk-runner`), and outbound WebSocket bridges.
 */
export interface FrameTransport {
  send(frame: Record<string, unknown>): void;
  onFrame(listener: (frame: Record<string, unknown>) => void): () => void;
  onClose(listener: (reason?: string) => void): () => void;
  close(): void;
}

export type FrameTransportFactory = () => FrameTransport;

export interface RemoteProviderOptions {
  readonly id: string;
  readonly connect: FrameTransportFactory;
  readonly capabilities?: Partial<ProviderCapabilities>;
  /** Maximum milliseconds to wait for unary RPC calls (`health`, `listModels`, `startSegment`, etc.). */
  readonly callTimeoutMs?: number;
}

interface RpcRequestFrame {
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

/**
 * Wraps any Node Readable/Writable NDJSON pair (stdin/stdout, child process pipes, SSH stdio)
 * into a `FrameTransport`.
 */
export function createStreamFrameTransport(
  input: Readable,
  output: Writable,
  onCloseAction?: () => void,
): FrameTransport {
  const frameListeners = new Set<(frame: Record<string, unknown>) => void>();
  const closeListeners = new Set<(reason?: string) => void>();
  let closed = false;

  const notifyClose = (reason?: string) => {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) {
      listener(reason);
    }
  };

  attachLineReader(input, (line) => {
    if (!line.trim().startsWith("{")) return;
    try {
      const frame = JSON.parse(line) as Record<string, unknown>;
      for (const listener of frameListeners) {
        listener(frame);
      }
    } catch {
      // ignore non-protocol noise
    }
  });

  input.on("close", () => notifyClose("stream_closed"));
  input.on("end", () => notifyClose("stream_ended"));

  return {
    send(frame) {
      if (!closed && output.writable) {
        output.write(`${JSON.stringify(frame)}\n`);
      }
    },
    onFrame(listener) {
      frameListeners.add(listener);
      return () => {
        frameListeners.delete(listener);
      };
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close() {
      notifyClose("closed");
      onCloseAction?.();
    },
  };
}

/**
 * Transport-agnostic `ProviderAdapter` talking Pitchfork's JSON-frame protocol over any `FrameTransport`
 * (local stdio plugin, Tailscale SSH pipe, or outbound WebSocket host connection).
 */
export class RemoteProviderAdapter implements ProviderAdapter {
  readonly #options: RemoteProviderOptions;
  #transport: FrameTransport | null = null;
  #reqId = 0;
  readonly #pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  readonly #streams = new Map<number, AsyncEventQueue<CanonicalEvent>>();

  constructor(options: RemoteProviderOptions) {
    this.#options = options;
  }

  id(): string {
    return this.#options.id;
  }

  capabilities(): ProviderCapabilities {
    return {
      steerMode: "queue",
      supportsResume: true,
      supportsUsage: false,
      permissionModes: ["ask", "auto", "full"],
      reasoningLevels: ["low", "medium", "high"],
      ...this.#options.capabilities,
    };
  }

  async health(): Promise<HealthStatus> {
    return (await this.#call("health", {})) as HealthStatus;
  }

  async listModels(cwd?: string): Promise<readonly ModelInfo[]> {
    return (await this.#call("listModels", cwd !== undefined ? { cwd } : {})) as ModelInfo[];
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    return (await this.#call("startSegment", { config })) as ActiveSegment;
  }

  async resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment> {
    return (await this.#call("resumeSegment", { segment, config })) as ActiveSegment;
  }

  sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    return this.#callStream("sendTurn", { segment, input });
  }

  steerTurn(segment: ActiveSegment, input: SteerInput): AsyncIterable<CanonicalEvent> {
    return this.#callStream("steerTurn", { segment, input });
  }

  async resolveInteraction(
    segment: ActiveSegment,
    interactionId: string,
    response: InteractionResponse,
  ): Promise<void> {
    await this.#call("resolveInteraction", { segment, interactionId, response });
  }

  /**
   * Forwards an in-place turn interrupt to the remote host. Throws when the
   * remote adapter does not implement `interruptTurn`, so callers can fall
   * back to sealing the segment cleanly.
   */
  async interruptTurn(segment: ActiveSegment): Promise<void> {
    const result = (await this.#call("interruptTurn", { segment })) as
      | { readonly supported?: boolean }
      | undefined;
    if (result?.supported !== true) {
      throw new Error(
        `Remote provider '${this.#options.id}' does not support in-place turn interruption`,
      );
    }
  }

  async stopSegment(segment: ActiveSegment, intent: StopIntent): Promise<void> {
    await this.#call("stopSegment", { segment, intent });
  }

  closeTransport(): void {
    this.#transport?.close();
    this.#transport = null;
  }

  #ensureTransport(): FrameTransport {
    if (this.#transport) {
      return this.#transport;
    }
    const transport = this.#options.connect();
    this.#transport = transport;

    transport.onFrame((frame) => {
      const id = typeof frame["id"] === "number" ? frame["id"] : -1;
      const frameType = typeof frame["type"] === "string" ? frame["type"] : "";

      if (frameType === "event") {
        const stream = this.#streams.get(id);
        if (stream && frame["event"]) {
          stream.push(frame["event"] as CanonicalEvent);
        }
        return;
      }

      if (frameType === "stream_end") {
        const stream = this.#streams.get(id);
        if (stream) {
          this.#streams.delete(id);
          stream.close();
        }
        return;
      }

      if (frameType === "response") {
        const pending = this.#pending.get(id);
        if (pending) {
          this.#pending.delete(id);
          if (frame["error"]) {
            pending.reject(new Error(String(frame["error"])));
          } else {
            pending.resolve(frame["result"]);
          }
        }
      }
    });

    transport.onClose((reason) => {
      if (this.#transport === transport) {
        this.#transport = null;
      }
      for (const [id, pending] of this.#pending.entries()) {
        this.#pending.delete(id);
        pending.reject(
          new Error(`Remote provider '${this.#options.id}' disconnected (${reason ?? "closed"})`),
        );
      }
      for (const [id, stream] of this.#streams.entries()) {
        this.#streams.delete(id);
        stream.push({
          kind: "error",
          message: `Remote provider '${this.#options.id}' disconnected`,
          retryable: true,
        });
        stream.push({ kind: "turn_completed", status: "interrupted" });
        stream.close();
      }
    });

    return transport;
  }

  #call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const transport = this.#ensureTransport();
    const id = ++this.#reqId;
    const req: RpcRequestFrame = { id, method, params };
    const timeoutMs = this.#options.callTimeoutMs ?? 30_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending.delete(id)) {
          reject(
            new Error(
              `Remote provider '${this.#options.id}' timed out on ${method} after ${timeoutMs}ms`,
            ),
          );
        }
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      transport.send(req as unknown as Record<string, unknown>);
    });
  }

  #callStream(method: string, params: Record<string, unknown>): AsyncIterable<CanonicalEvent> {
    const transport = this.#ensureTransport();
    const id = ++this.#reqId;
    const queue = new AsyncEventQueue<CanonicalEvent>();
    this.#streams.set(id, queue);
    const req: RpcRequestFrame = { id, method, params };
    transport.send(req as unknown as Record<string, unknown>);
    return queue;
  }
}

/**
 * Host-side protocol handler serving any local `ProviderAdapter` over any `FrameTransport`
 * (stdio pipes, SSH runner, or outbound WebSocket connection).
 */
export function runFrameProviderHost(
  adapter: ProviderAdapter,
  transport: FrameTransport,
): () => void {
  return transport.onFrame((frame) => {
    const id = typeof frame["id"] === "number" ? frame["id"] : -1;
    const method = typeof frame["method"] === "string" ? frame["method"] : "";
    const params =
      frame["params"] && typeof frame["params"] === "object"
        ? (frame["params"] as Record<string, unknown>)
        : {};

    void (async () => {
      try {
        switch (method) {
          case "health":
            transport.send({ type: "response", id, result: await adapter.health() });
            break;
          case "listModels":
            transport.send({
              type: "response",
              id,
              result: await adapter.listModels(
                typeof params["cwd"] === "string" ? params["cwd"] : undefined,
              ),
            });
            break;
          case "startSegment":
            transport.send({
              type: "response",
              id,
              result: await adapter.startSegment(params["config"] as SegmentConfig),
            });
            break;
          case "resumeSegment":
            transport.send({
              type: "response",
              id,
              result: await adapter.resumeSegment(
                params["segment"] as SegmentRecord,
                params["config"] as SegmentConfig,
              ),
            });
            break;
          case "sendTurn": {
            const stream = adapter.sendTurn(
              params["segment"] as ActiveSegment,
              params["input"] as TurnInput,
            );
            for await (const event of stream) {
              transport.send({ type: "event", id, event });
            }
            transport.send({ type: "stream_end", id });
            break;
          }
          case "steerTurn": {
            const stream = adapter.steerTurn(
              params["segment"] as ActiveSegment,
              params["input"] as SteerInput,
            );
            for await (const event of stream) {
              transport.send({ type: "event", id, event });
            }
            transport.send({ type: "stream_end", id });
            break;
          }
          case "resolveInteraction":
            await adapter.resolveInteraction(
              params["segment"] as ActiveSegment,
              String(params["interactionId"]),
              params["response"] as InteractionResponse,
            );
            transport.send({ type: "response", id, result: { ok: true } });
            break;
          case "interruptTurn":
            if (!adapter.interruptTurn) {
              transport.send({
                type: "response",
                id,
                result: { ok: false, supported: false },
              });
              break;
            }
            await adapter.interruptTurn(params["segment"] as ActiveSegment);
            transport.send({ type: "response", id, result: { ok: true, supported: true } });
            break;
          case "stopSegment":
            await adapter.stopSegment(
              params["segment"] as ActiveSegment,
              params["intent"] as StopIntent,
            );
            transport.send({ type: "response", id, result: { ok: true } });
            break;
          default:
            transport.send({ type: "response", id, error: `Unknown method: ${method}` });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (method === "sendTurn" || method === "steerTurn") {
          transport.send({
            type: "event",
            id,
            event: { kind: "error", message, retryable: false },
          });
          transport.send({
            type: "event",
            id,
            event: { kind: "turn_completed", status: "failed" },
          });
          transport.send({ type: "stream_end", id });
        } else {
          transport.send({ type: "response", id, error: message });
        }
      }
    })();
  });
}
