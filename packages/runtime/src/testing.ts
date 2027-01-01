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

export type MockTurnHandler = (ctx: {
  readonly segment: ActiveSegment;
  readonly config: SegmentConfig;
  readonly input: TurnInput;
  readonly waitForInteraction: (interactionId: string) => Promise<InteractionResponse>;
}) => AsyncIterable<CanonicalEvent>;

export class MockProviderAdapter implements ProviderAdapter {
  readonly #id: string;
  readonly #supportsResume: boolean;
  readonly startedConfigs: SegmentConfig[] = [];
  readonly resumedSegments: { segment: SegmentRecord; config: SegmentConfig }[] = [];
  readonly stoppedSegments: { segment: ActiveSegment; intent: StopIntent }[] = [];
  readonly resolvedInteractions: { interactionId: string; response: InteractionResponse }[] = [];
  readonly interruptedTurns: ActiveSegment[] = [];
  failResume = false;

  #handler: MockTurnHandler;
  readonly #configBySegment = new Map<string, SegmentConfig>();
  readonly #interactionWaiters = new Map<string, (response: InteractionResponse) => void>();
  #activeTurnIterator: AsyncIterator<CanonicalEvent> | null = null;
  #sessionCounter = 0;

  constructor(
    id: string,
    handler?: MockTurnHandler,
    options?: { readonly supportsResume?: boolean },
  ) {
    this.#id = id;
    this.#supportsResume = options?.supportsResume ?? true;
    this.#handler =
      handler ??
      async function* ({ input }) {
        yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
        yield { kind: "text_delta", text: `[${id}] echo: ${input.text}` };
        yield { kind: "turn_completed", status: "completed" };
      };
  }

  setHandler(handler: MockTurnHandler): void {
    this.#handler = handler;
  }

  id(): string {
    return this.#id;
  }

  capabilities(): ProviderCapabilities {
    return {
      steerMode: "inject",
      supportsToolFreeReflection: true,
      supportsResume: this.#supportsResume,
      supportsUsage: false,
      permissionModes: ["ask", "auto", "full"],
      reasoningLevels: ["low", "medium", "high"],
    };
  }

  async health(): Promise<HealthStatus> {
    return { status: "ready", version: "mock-1.0.0" };
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    return [{ id: `${this.#id}-default`, label: `${this.#id} Default`, isDefault: true }];
  }

  async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
    this.startedConfigs.push(config);
    this.#configBySegment.set(config.segmentId, config);
    const nativeSessionId = `${this.#id}_ses_${++this.#sessionCounter}`;
    return {
      segmentId: config.segmentId,
      ownerId: config.ownerId,
      provider: this.#id,
      nativeSessionId,
      restorable: this.#supportsResume,
    };
  }

  async resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment> {
    this.resumedSegments.push({ segment, config });
    if (this.failResume) {
      throw new Error("Simulated stale session on disk");
    }
    this.#configBySegment.set(segment.id, config);
    return {
      segmentId: segment.id,
      ownerId: segment.ownerId,
      provider: this.#id,
      ...(segment.nativeSessionId !== undefined
        ? { nativeSessionId: segment.nativeSessionId }
        : {}),
      restorable: true,
    };
  }

  sendTurn(segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
    const config = this.#configBySegment.get(segment.segmentId)!;
    const inner = this.#handler({
      segment,
      config,
      input,
      waitForInteraction: (interactionId) =>
        new Promise<InteractionResponse>((resolve) => {
          this.#interactionWaiters.set(interactionId, resolve);
        }),
    });
    const iterator = inner[Symbol.asyncIterator]();
    this.#activeTurnIterator = iterator;
    return {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<CanonicalEvent>> => {
          const result = await iterator.next();
          if (result.done) {
            if (this.#activeTurnIterator === iterator) this.#activeTurnIterator = null;
          }
          return result;
        },
        return: async (): Promise<IteratorResult<CanonicalEvent>> => {
          if (this.#activeTurnIterator === iterator) this.#activeTurnIterator = null;
          if (typeof iterator.return === "function") {
            return iterator.return(undefined as never);
          }
          return { value: undefined as never, done: true };
        },
        throw: async (error?: unknown): Promise<IteratorResult<CanonicalEvent>> => {
          if (this.#activeTurnIterator === iterator) this.#activeTurnIterator = null;
          if (typeof iterator.throw === "function") {
            return iterator.throw(error);
          }
          throw error;
        },
      }),
    };
  }

  /**
   * Aborts the in-flight turn without stopping the segment: ends the active
   * handler stream and records the call for assertions. The next `sendTurn`
   * runs on the same segment/session.
   */
  async interruptTurn(segment: ActiveSegment): Promise<void> {
    this.interruptedTurns.push(segment);
    const iterator = this.#activeTurnIterator;
    this.#activeTurnIterator = null;
    if (iterator && typeof iterator.return === "function") {
      // Request completion without blocking: a suspended handler generator may
      // still be unwinding internal work, and callers must not deadlock on it.
      void iterator.return(undefined as never);
    }
  }

  async *steerTurn(segment: ActiveSegment, input: SteerInput): AsyncIterable<CanonicalEvent> {
    yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
    yield { kind: "text_delta", text: `[${this.#id} steered:${segment.ownerId}] ${input.text}` };
    yield { kind: "turn_completed", status: "completed" };
  }

  async resolveInteraction(
    _segment: ActiveSegment,
    interactionId: string,
    response: InteractionResponse,
  ): Promise<void> {
    this.resolvedInteractions.push({ interactionId, response });
    const waiter = this.#interactionWaiters.get(interactionId);
    if (waiter) {
      this.#interactionWaiters.delete(interactionId);
      waiter(response);
    }
  }

  async stopSegment(segment: ActiveSegment, intent: StopIntent): Promise<void> {
    this.stoppedSegments.push({ segment, intent });
  }
}
