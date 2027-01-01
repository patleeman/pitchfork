import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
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
import { newSegmentId } from "@pitchfork/core";
import {
  AntigravityProviderAdapter,
  createStreamFrameTransport,
  OpencodeProviderAdapter,
  RemoteProviderAdapter,
  runFrameProviderHost,
} from "@pitchfork/providers";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];

function makeTempDir(prefix = "pitchfork-interrupt-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(overrides: Partial<SegmentConfig> = {}): SegmentConfig {
  return {
    ownerId: "main",
    segmentId: newSegmentId(),
    role: "worker",
    systemInstructions: "# System Contract\nFollow Pitchfork rules.",
    mcpServer: {
      name: "pitchfork",
      url: "http://127.0.0.1:4770/mcp",
      bearerToken: "fk_secret_token_value",
      eagerTools: ["wiki_read"],
    },
    options: { permissionMode: "full" },
    ...overrides,
  };
}

async function drain(stream: AsyncIterable<CanonicalEvent>, sink: CanonicalEvent[]): Promise<void> {
  for await (const ev of stream) sink.push(ev);
}

function lastCompletion(events: readonly CanonicalEvent[]): CanonicalEvent | undefined {
  return events.findLast((ev) => ev.kind === "turn_completed");
}

function tick(ms = 50): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("in-place turn interruption", () => {
  it("OpenCode interruptTurn aborts the turn and keeps the session for the next turn", async () => {
    const dir = makeTempDir();
    const callsFile = path.join(dir, "calls.jsonl");
    const marker = path.join(dir, "finish");
    const executable = path.join(dir, "fake-opencode.mjs");
    fs.writeFileSync(
      executable,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");
const sessionIdx = args.indexOf("--session");
const sessionID =
  sessionIdx !== -1 && args[sessionIdx + 1] ? args[sessionIdx + 1] : "oc_ses_hang";
if (fs.existsSync(${JSON.stringify(marker)})) {
  console.log(JSON.stringify({ type: "text", sessionID, part: { text: "done" } }));
  console.log(JSON.stringify({ type: "step_finish", sessionID, part: { reason: "stop" } }));
} else {
  console.log(JSON.stringify({ type: "text", sessionID, part: { text: "partial" } }));
  setInterval(() => {}, 1000);
}
`,
      { mode: 0o700 },
    );

    const adapter = new OpencodeProviderAdapter({ executable });
    const seg = await adapter.startSegment(makeConfig({ cwd: dir }));
    const events: CanonicalEvent[] = [];
    const consuming = drain(adapter.sendTurn(seg, { clientRequestId: "r1", text: "hang" }), events);
    await tick();
    await adapter.interruptTurn(seg);
    await consuming;

    expect(lastCompletion(events)).toMatchObject({ kind: "turn_completed", status: "interrupted" });
    expect(events.some((ev) => ev.kind === "error")).toBe(false);

    // Segment state and native session survive: the next turn resumes the same session.
    fs.writeFileSync(marker, "done");
    const events2: CanonicalEvent[] = [];
    for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r2", text: "next" })) {
      events2.push(ev);
    }
    expect(lastCompletion(events2)).toMatchObject({ kind: "turn_completed", status: "completed" });

    const calls = fs
      .readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("--session");
    expect(calls[1]![calls[1]!.indexOf("--session") + 1]).toBe("oc_ses_hang");

    await adapter.stopSegment(seg, "release");
  });

  it("Antigravity interruptTurn aborts the turn without stopping the segment", async () => {
    const dir = makeTempDir();
    const callsFile = path.join(dir, "calls.jsonl");
    const marker = path.join(dir, "finish");
    const executable = path.join(dir, "fake-agy.mjs");
    fs.writeFileSync(
      executable,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");
const convIdx = args.indexOf("--conversation");
const cid = convIdx >= 0 ? args[convIdx + 1] : undefined;
if (fs.existsSync(${JSON.stringify(marker)})) {
  process.stdout.write(JSON.stringify({
    event: "result",
    result: { conversation_id: cid ?? "conv_done", status: "SUCCESS", response: "done" }
  }) + "\\n");
} else {
  process.stdout.write(JSON.stringify({ conversation_id: "conv_hang_1" }) + "\\n");
  setInterval(() => {}, 1000);
}
`,
      { mode: 0o700 },
    );

    const adapter = new AntigravityProviderAdapter({ executable });
    const cfg = makeConfig({ cwd: dir });
    const seg = await adapter.startSegment(cfg);
    const events: CanonicalEvent[] = [];
    const consuming = drain(adapter.sendTurn(seg, { clientRequestId: "r1", text: "hang" }), events);
    await tick();
    await adapter.interruptTurn(seg);
    await consuming;

    expect(lastCompletion(events)).toMatchObject({ kind: "turn_completed", status: "interrupted" });
    expect(events.some((ev) => ev.kind === "error")).toBe(false);

    // The conversation ID survived; the next turn resumes the same conversation.
    fs.writeFileSync(marker, "done");
    const events2: CanonicalEvent[] = [];
    for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r2", text: "next" })) {
      events2.push(ev);
    }
    expect(lastCompletion(events2)).toMatchObject({ kind: "turn_completed", status: "completed" });

    const calls = fs
      .readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("--conversation");
    expect(calls[1]![calls[1]!.indexOf("--conversation") + 1]).toBe("conv_hang_1");

    await adapter.stopSegment(seg, "release");
  });

  it("forwards interruptTurn over the frame transport and reports unsupported adapters", async () => {
    const interrupted: ActiveSegment[] = [];
    const hostAdapter: ProviderAdapter = {
      id: () => "remote-mock",
      capabilities: (): ProviderCapabilities => ({
        steerMode: "queue",
        supportsResume: true,
        supportsUsage: false,
        permissionModes: ["ask", "full"],
        reasoningLevels: ["low", "high"],
      }),
      async health(): Promise<HealthStatus> {
        return { status: "ready" };
      },
      async listModels(): Promise<readonly ModelInfo[]> {
        return [];
      },
      async startSegment(config: SegmentConfig): Promise<ActiveSegment> {
        return {
          segmentId: config.segmentId,
          ownerId: config.ownerId,
          provider: "remote-mock",
          restorable: true,
        };
      },
      async resumeSegment(segment: SegmentRecord, config: SegmentConfig): Promise<ActiveSegment> {
        return {
          segmentId: config.segmentId,
          ownerId: config.ownerId,
          provider: "remote-mock",
          restorable: true,
        };
      },
      sendTurn(_segment: ActiveSegment, input: TurnInput): AsyncIterable<CanonicalEvent> {
        return (async function* () {
          yield { kind: "turn_accepted", clientRequestId: input.clientRequestId };
          yield { kind: "turn_completed", status: "completed" };
        })();
      },
      steerTurn(): AsyncIterable<CanonicalEvent> {
        return (async function* () {})();
      },
      async resolveInteraction(
        _segment: ActiveSegment,
        _interactionId: string,
        _response: InteractionResponse,
      ): Promise<void> {},
      async interruptTurn(segment: ActiveSegment): Promise<void> {
        interrupted.push(segment);
      },
      async stopSegment(_segment: ActiveSegment, _intent: StopIntent): Promise<void> {},
    };

    const toClient = new PassThrough();
    const toServer = new PassThrough();
    const client = new RemoteProviderAdapter({
      id: "remote-mock",
      connect: () => createStreamFrameTransport(toServer, toClient),
    });
    runFrameProviderHost(hostAdapter, createStreamFrameTransport(toClient, toServer));

    const segment: ActiveSegment = {
      segmentId: newSegmentId(),
      ownerId: "main",
      provider: "remote-mock",
      restorable: true,
    };
    await client.interruptTurn(segment);
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0]).toMatchObject({ segmentId: segment.segmentId });

    // An adapter without interruptTurn reports unsupported; the client throws so
    // callers can fall back to sealing cleanly.
    const { interruptTurn: _drop, ...withoutInterrupt } = hostAdapter;
    const toClient2 = new PassThrough();
    const toServer2 = new PassThrough();
    const client2 = new RemoteProviderAdapter({
      id: "remote-mock-2",
      connect: () => createStreamFrameTransport(toServer2, toClient2),
    });
    runFrameProviderHost(
      withoutInterrupt as ProviderAdapter,
      createStreamFrameTransport(toClient2, toServer2),
    );
    await expect(client2.interruptTurn(segment)).rejects.toThrow(/does not support/);
  });
});
