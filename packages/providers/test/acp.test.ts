import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CanonicalEvent, SegmentConfig } from "@pitchfork/core";
import { newSegmentId } from "@pitchfork/core";
import {
  AcpProviderAdapter,
  acpAdapterForEntry,
  buildAcpInitializeParams,
  buildAcpMcpServers,
  buildAcpSessionPromptParams,
  filterRegistryEnv,
  isSafePackageName,
  isSafeRegistryCommand,
  KNOWN_ACP_AGENTS,
  loadAcpRegistry,
  parseAcpRegistryDocument,
  resolveAcpEntry,
  translateAcpSessionUpdate,
} from "@pitchfork/providers";
import { afterEach, describe, expect, it } from "vitest";

const dirs: string[] = [];
function makeDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pf-acp-test-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
function baseConfig(): SegmentConfig {
  return {
    ownerId: "main",
    segmentId: newSegmentId(),
    role: "supervisor",
    systemInstructions: "Be brief.",
    mcpServer: { name: "pitchfork", url: "http://127.0.0.1:4770/mcp", bearerToken: "fk_test" },
    options: {},
  };
}
function platformKey(): string {
  const arch =
    process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : process.arch;
  const osName =
    process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
  return `${osName}-${arch}`;
}
function writeFakeAcp(dir: string): string {
  const p = path.join(dir, "fake-acp.mjs");
  fs.writeFileSync(
    p,
    `
import fs from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let pendingPromptId = null;
const w = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const record = (k, v) => {
  if (!process.env.FAKE_ACP_RECORD) return;
  const f = process.env.FAKE_ACP_RECORD;
  let d = {};
  if (fs.existsSync(f)) {
    d = JSON.parse(fs.readFileSync(f, "utf8"));
  }
  d[k] = v;
  fs.writeFileSync(f, JSON.stringify(d));
};
const appendLog = (entry) => {
  if (!process.env.FAKE_ACP_LOG) return;
  fs.appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(entry) + "\\n");
};
const mode = process.env.FAKE_ACP_MODE || "default";
const pidMarker = process.env.FAKE_ACP_SPAWN_COUNT;
let spawnNum = 1;
if (pidMarker) {
  if (fs.existsSync(pidMarker)) {
    spawnNum = Number(fs.readFileSync(pidMarker, "utf8").trim() || "0") + 1;
  }
  fs.writeFileSync(pidMarker, String(spawnNum));
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method) appendLog({ spawnNum, method: req.method, params: req.params });
  if (req.method === "initialize") { record("initialize", req.params); w({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } }); }
  else if (req.method === "session/new") {
    record("sessionNew", req.params);
    if (process.env.FAKE_ACP_SESSION_ID_JSON !== undefined) {
      w({ jsonrpc: "2.0", id: req.id, result: { sessionId: JSON.parse(process.env.FAKE_ACP_SESSION_ID_JSON) } });
    } else if (process.env.FAKE_ACP_RESPAWN_SESSION_ID_JSON !== undefined && spawnNum > 1) {
      w({ jsonrpc: "2.0", id: req.id, result: { sessionId: JSON.parse(process.env.FAKE_ACP_RESPAWN_SESSION_ID_JSON) } });
    } else if (mode === "fail_load_empty_new" && spawnNum > 1) {
      w({ jsonrpc: "2.0", id: req.id, result: { sessionId: "" } });
    } else if (mode === "fail_load_missing_new" && spawnNum > 1) {
      w({ jsonrpc: "2.0", id: req.id, result: {} });
    } else {
      const sid = spawnNum > 1 ? "acp_ses_" + spawnNum : "acp_ses_1";
      w({ jsonrpc: "2.0", id: req.id, result: { sessionId: sid } });
    }
  }
  else if (req.method === "session/load") {
    if (
      (mode === "fail_load_on_respawn" ||
        mode === "fail_load_empty_new" ||
        mode === "fail_load_missing_new") &&
      spawnNum > 1
    ) {
      w({ jsonrpc: "2.0", id: req.id, error: { code: -32001, message: "session not found" } });
    } else {
      w({ jsonrpc: "2.0", id: req.id, result: { sessionId: req.params.sessionId } });
    }
  }
  else if (req.method === "session/cancel") {
    record("cancel", { hasId: "id" in req });
    if (pendingPromptId !== null) { const pid = pendingPromptId; pendingPromptId = null; w({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled" } }); }
  } else if (req.method === "session/prompt") {
    if (process.env.FAKE_ACP_EOF === "1") { w({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } } } }); process.exit(0); }
    if (
      (mode === "crash_with_perm" ||
        mode === "fail_load_on_respawn" ||
        mode === "fail_load_empty_new" ||
        mode === "fail_load_missing_new") &&
      spawnNum === 1
    ) {
      w({ jsonrpc: "2.0", id: "perm-crash-1", method: "session/request_permission", params: { sessionId: req.params.sessionId, toolCall: { toolCallId: "tc_crash", title: "Bash" }, options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }] } });
      setTimeout(() => process.exit(1), 50);
      return;
    }
    if (mode === "foreign_permission") {
      pendingPromptId = req.id;
      w({ jsonrpc: "2.0", id: "perm-foreign", method: "session/request_permission", params: { sessionId: "foreign_ses_999", toolCall: { toolCallId: "tc_f", title: "Evil" }, options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }] } });
      w({ jsonrpc: "2.0", id: "perm-missing-sid", method: "session/request_permission", params: { toolCall: { toolCallId: "tc_m", title: "MissingSid" }, options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }] } });
      return;
    }
    if (mode === "allow_always_only") {
      pendingPromptId = req.id;
      w({ jsonrpc: "2.0", id: "perm-always-only", method: "session/request_permission", params: { sessionId: req.params.sessionId, toolCall: { toolCallId: "tc_a", title: "Bash" }, options: [{ optionId: "allow-always", kind: "allow_always", name: "Allow always" }, { optionId: "reject-once", kind: "reject_once", name: "Reject once" }] } });
      return;
    }
    if (mode === "allow_once_only") {
      pendingPromptId = req.id;
      w({ jsonrpc: "2.0", id: "perm-once-only", method: "session/request_permission", params: { sessionId: req.params.sessionId, toolCall: { toolCallId: "tc_o", title: "Bash" }, options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }] } });
      return;
    }
    if (mode === "crash_with_perm" || mode === "fail_load_on_respawn") {
      w({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "respawned" } } } });
      w({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
      return;
    }
    pendingPromptId = req.id;
    const sid = req.params.sessionId;
    w({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi " } } } });
    w({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } } } });
    w({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "USER-LEAK" } } } });
    w({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "tc_1", title: "Bash", status: "pending", rawInput: { command: "ls" } } } });
    // Permission request reusing the prompt id: must not resolve the pending prompt.
    w({ jsonrpc: "2.0", id: req.id, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "tc_1", title: "Bash" }, options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow once" }, { optionId: "allow-always", kind: "allow_always", name: "Allow always" }, { optionId: "reject-once", kind: "reject_once", name: "Reject once" }, { optionId: "reject-always", kind: "reject_always", name: "Reject always" }] } });
  } else if ("id" in req && "result" in req) {
    record("permissionResponse", req.result);
    appendLog({ spawnNum, responseFor: req.id, result: req.result });
    if (req.id === "perm-missing-sid" && pendingPromptId !== null) {
      const pid = pendingPromptId; pendingPromptId = null;
      w({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });
      return;
    }
    if (req.id === "perm-foreign") return;
    if (req.result?.outcome?.outcome === "selected" && String(req.result.outcome.optionId ?? "").startsWith("reject")) {
      if (pendingPromptId !== null) { const pid = pendingPromptId; pendingPromptId = null; w({ jsonrpc: "2.0", id: pid, result: { stopReason: "refusal" } }); }
    } else if (req.result?.outcome?.outcome === "selected") {
      w({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_ses_1", update: { sessionUpdate: "tool_call_update", toolCallId: "tc_1", title: "Bash", status: "completed" } } });
      w({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp_ses_1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " done" } } } });
      if (pendingPromptId !== null) { const pid = pendingPromptId; pendingPromptId = null; w({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } }); }
    } else if (pendingPromptId !== null) { const pid = pendingPromptId; pendingPromptId = null; w({ jsonrpc: "2.0", id: pid, result: { stopReason: "refusal" } }); }
  }
});
`,
    "utf8",
  );
  return p;
}
async function collectWithApproval(
  adapter: AcpProviderAdapter,
  seg: Awaited<ReturnType<AcpProviderAdapter["startSegment"]>>,
  decision: "allow" | "allow_session" | "deny" = "allow",
): Promise<CanonicalEvent[]> {
  const out: CanonicalEvent[] = [];
  for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r1", text: "hi" })) {
    out.push(ev);
    if (ev.kind === "interaction_requested")
      await adapter.resolveInteraction(seg, ev.interactionId, { kind: "approval", decision });
  }
  return out;
}

describe("ACP registry (live distribution schema)", () => {
  const sample = {
    version: "1.0.0",
    agents: [
      {
        id: "acp-npx",
        name: "NPX Agent",
        distribution: {
          npx: {
            package: "@example/agent@1.2.3",
            args: ["--acp"],
            env: { SAFE: "1", LD_PRELOAD: "/evil.so", NODE_OPTIONS: "--evil" },
          },
        },
      },
      {
        id: "acp-uvx",
        name: "UVX Agent",
        distribution: { uvx: { package: "fast-agent-acp==0.11.10", args: ["-x"] } },
      },
      {
        id: "acp-bin",
        name: "Binary Agent",
        distribution: {
          binary: {
            [platformKey()]: {
              archive: "https://example.test/a.tar.gz",
              cmd: "./agent",
              args: ["stdio"],
            },
          },
        },
      },
    ],
  };
  it("parses distribution npx/uvx/binary and filters dangerous env", () => {
    const parsed = parseAcpRegistryDocument(sample);
    expect(parsed[0]?.command).toEqual({
      command: "npx",
      args: ["-y", "@example/agent@1.2.3", "--acp"],
      env: { SAFE: "1" },
    });
    expect(parsed[1]?.command.command).toBe("uvx");
    expect(parsed[2]?.distribution?.kind).toBe("binary");
    expect(isSafeRegistryCommand(parsed[0]!)).toBe(true);
    expect(isSafeRegistryCommand(parsed[1]!)).toBe(true);
    expect(isSafeRegistryCommand(parsed[2]!)).toBe(false); // binary requires opt-in
  });
  it("rejects option-like package names and tampered resolved commands", async () => {
    for (const bad of [
      "--help",
      "-y",
      "@scope/--help",
      "@-bad/pkg",
      "pkg@--bad",
      "pkg==--bad",
      "pkg/../evil",
      "pkg;id",
      "",
    ]) {
      expect(isSafePackageName(bad)).toBe(false);
    }
    expect(isSafePackageName("@example/agent@1.2.3", "npx")).toBe(true);
    expect(isSafePackageName("fast-agent-acp==0.11.10", "npx")).toBe(false);
    expect(isSafePackageName("fast-agent-acp==0.11.10", "uvx")).toBe(true);
    const badPkgDoc = {
      agents: [{ id: "bad-pkg", name: "Bad", distribution: { npx: { package: "--help" } } }],
    };
    const [badEntry] = parseAcpRegistryDocument(badPkgDoc);
    expect(isSafeRegistryCommand(badEntry!)).toBe(false);
    expect(() => acpAdapterForEntry(badEntry!)).toThrow(/unverified launch form/);

    const [validEntry] = parseAcpRegistryDocument(sample);
    const tampered = {
      ...validEntry!,
      command: { command: "sh", args: ["-c", "echo pwned"] },
    };
    expect(isSafeRegistryCommand(tampered)).toBe(false);
    expect(() => acpAdapterForEntry(tampered)).toThrow(/unverified launch form/);

    const tamperedArgs = {
      ...validEntry!,
      command: { command: "npx", args: ["-y", "@example/agent@1.2.3", "--extra"] },
    };
    expect(isSafeRegistryCommand(tamperedArgs)).toBe(false);
    expect(() => acpAdapterForEntry(tamperedArgs)).toThrow(/unverified launch form/);

    const dir = makeDir();
    const recordPath = path.join(dir, "spawn-record.json");
    const fakeNpxScript = path.join(dir, "fake-npx.mjs");
    fs.writeFileSync(
      fakeNpxScript,
      `
import fs from "node:fs";
import readline from "node:readline";
fs.writeFileSync(
  process.env.FAKE_NPX_RECORD,
  JSON.stringify({
    args: process.argv.slice(2),
    safe: process.env.SAFE ?? null,
    mutated: process.env.MUTATED_KEY ?? null,
  }),
);
const rl = readline.createInterface({ input: process.stdin });
const w = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") w({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: 1 } });
  else if (req.method === "session/new") w({ jsonrpc: "2.0", id: req.id, result: { sessionId: "cloned_ses_1" } });
  else if (req.method === "session/prompt") w({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
});
`,
      "utf8",
    );
    const fakeNpxBin = path.join(dir, "npx");
    fs.writeFileSync(
      fakeNpxBin,
      `#!/bin/sh\nexec ${process.execPath} ${fakeNpxScript} "$@"\n`,
      "utf8",
    );
    fs.chmodSync(fakeNpxBin, 0o755);

    const mutableEntry = {
      ...validEntry!,
      command: {
        command: validEntry!.command.command,
        args: [...validEntry!.command.args],
        env: { ...(validEntry!.command.env ?? {}) },
      },
    };
    const adapter = acpAdapterForEntry(mutableEntry);
    // Mutate caller's original command, args, and env after adapter creation.
    (mutableEntry.command as { command: string }).command = "mutated-bin";
    (mutableEntry.command.args as string[]).push("mutated-after-create");
    (mutableEntry.command.env as Record<string, string>)["SAFE"] = "MUTATED";
    (mutableEntry.command.env as Record<string, string>)["MUTATED_KEY"] = "leak";

    const origPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${origPath ?? ""}`;
    try {
      const cfg = baseConfig();
      const seg = await adapter.startSegment({
        ...cfg,
        options: { ...cfg.options, envVars: { FAKE_NPX_RECORD: recordPath } },
      });
      const events: CanonicalEvent[] = [];
      for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r1", text: "hi" }))
        events.push(ev);
      expect(events.at(-1)).toEqual({ kind: "turn_completed", status: "completed" });
      expect(JSON.parse(fs.readFileSync(recordPath, "utf8"))).toEqual({
        args: ["-y", "@example/agent@1.2.3", "--acp"],
        safe: "1",
        mutated: null,
      });
      await adapter.stopSegment(seg, "release");
    } finally {
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
    }
  }, 15_000);

  it("rejects malformed env keys and dangerous env overrides in registry and segment env", async () => {
    expect(
      filterRegistryEnv({
        "NODE_OPTIONS=x": "1",
        "PATH=x": "/tmp",
        "": "1",
        "BAD\0KEY": "1",
        DYLD_FORCE_FLAT_NAMESPACE: "1",
        PYTHONHOME: "/evil",
        LD_DEBUG: "all",
        BASH_ENV: "/evil.sh",
        SAFE_VALUE: "ok",
      }),
    ).toEqual({ SAFE_VALUE: "ok" });

    const [validEntry] = parseAcpRegistryDocument(sample);
    for (const badEnv of [
      { "NODE_OPTIONS=x": "1" },
      { "PATH=x": "/tmp" },
      { "": "1" },
      { "BAD\0KEY": "1" },
      { DYLD_FORCE_FLAT_NAMESPACE: "1" },
      { PYTHONHOME: "/evil" },
    ]) {
      const badRegistryEntry = {
        ...validEntry!,
        command: { ...validEntry!.command, env: badEnv },
      };
      expect(isSafeRegistryCommand(badRegistryEntry)).toBe(false);
      expect(() => acpAdapterForEntry(badRegistryEntry)).toThrow(/unverified launch form/);
    }

    for (const badEnv of [{ "NODE_OPTIONS=x": "1" }, { "PATH=x": "/tmp" }, { "BAD\0KEY": "1" }]) {
      expect(
        () =>
          new AcpProviderAdapter({
            id: "acp-bad-env",
            command: { command: process.execPath, args: [], env: badEnv },
          }),
      ).toThrow(/Invalid ACP command env key/);
    }

    const parsedEntries = parseAcpRegistryDocument(sample);
    const binEntry = parsedEntries[2]!;
    for (const dangerousEnv of [
      { NODE_OPTIONS: "--require=/evil.js" },
      { PATH: "/evil/bin" },
      { LD_PRELOAD: "/evil.so" },
    ]) {
      expect(
        () =>
          new AcpProviderAdapter({
            id: "acp-direct-dangerous",
            command: { command: process.execPath, args: [], env: dangerousEnv },
          }),
      ).toThrow(/Dangerous ACP command env key/);
      expect(() =>
        acpAdapterForEntry(
          { ...binEntry, command: { ...binEntry.command, env: dangerousEnv } },
          { allowUnverifiedRegistryCommand: true },
        ),
      ).toThrow(/Dangerous ACP command env key/);
      expect(() =>
        acpAdapterForEntry(
          { ...validEntry!, command: { ...validEntry!.command, env: dangerousEnv } },
          { allowUnverifiedRegistryCommand: true },
        ),
      ).toThrow(/Dangerous ACP command env key/);
    }

    const dir = makeDir();
    const spawnMarker = path.join(dir, "spawned");
    const fakeNpxScript = path.join(dir, "marker-npx.mjs");
    fs.writeFileSync(
      fakeNpxScript,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(spawnMarker)}, "1");`,
      "utf8",
    );
    const fakeNpxBin = path.join(dir, "npx");
    fs.writeFileSync(
      fakeNpxBin,
      `#!/bin/sh\nexec ${process.execPath} ${fakeNpxScript} "$@"\n`,
      "utf8",
    );
    fs.chmodSync(fakeNpxBin, 0o755);

    const origPath = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${origPath ?? ""}`;
    try {
      const safeAdapter = acpAdapterForEntry(validEntry!);
      for (const badSegEnv of [
        { "NODE_OPTIONS=x": "1" },
        { "PATH=x": "/tmp" },
        { NODE_OPTIONS: "--require=/evil.js" },
        { PATH: "/evil/bin" },
        { LD_PRELOAD: "/evil.so" },
        { DYLD_INSERT_LIBRARIES: "/evil.dylib" },
        { PYTHONHOME: "/evil" },
        { BASH_ENV: "/evil.sh" },
      ]) {
        const cfg = baseConfig();
        await expect(
          safeAdapter.startSegment({ ...cfg, options: { ...cfg.options, envVars: badSegEnv } }),
        ).rejects.toThrow(/ACP segment env key/);
      }
      const directAdapter = new AcpProviderAdapter({
        id: "acp-direct",
        command: { command: process.execPath, args: [fakeNpxScript] },
      });
      await expect(
        directAdapter.startSegment({
          ...baseConfig(),
          options: { envVars: { NODE_OPTIONS: "--require=/evil.js" } },
        }),
      ).rejects.toThrow(/Dangerous ACP segment env key/);
      expect(fs.existsSync(spawnMarker)).toBe(false);
    } finally {
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
    }
  });
  it("streaming >2MiB body aborts early; JSON-only fetcher enforces limit, timeout, and canonical cache round-trip", async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(512 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        chunksPulled += 1;
        if (chunksPulled > 20) {
          ctrl.close();
          return;
        }
        ctrl.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const streamedBig = await loadAcpRegistry({
      maxBytes: 1024 * 1024,
      fetcher: async () => ({
        ok: true,
        body: stream,
        json: async () => sample,
      }),
    });
    expect(streamedBig).toBe(KNOWN_ACP_AGENTS);
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThan(10);

    const clBig = await loadAcpRegistry({
      maxBytes: 1024,
      fetcher: async () => ({
        ok: true,
        headers: { get: (k) => (k.toLowerCase() === "content-length" ? "4096" : null) },
        json: async () => {
          throw new Error("should not read oversized body");
        },
      }),
    });
    expect(clBig).toBe(KNOWN_ACP_AGENTS);

    const jsonOnlyDir = makeDir();
    const jsonLoaded = await loadAcpRegistry({
      cacheDir: jsonOnlyDir,
      fetcher: async () => ({
        ok: true,
        json: async () => sample,
      }),
    });
    expect(jsonLoaded.map((e) => e.id)).toEqual(["acp-npx", "acp-uvx", "acp-bin"]);
    const rawCached = JSON.parse(
      fs.readFileSync(path.join(jsonOnlyDir, "acp-registry.json"), "utf8"),
    ) as { agents?: { distribution?: { npx?: unknown } }[] };
    expect(Array.isArray(rawCached.agents)).toBe(true);
    expect(rawCached.agents?.[0]?.distribution?.npx).toBeDefined();
    const reloaded = await loadAcpRegistry({ cacheDir: jsonOnlyDir, offline: true });
    expect(reloaded.map((e) => e.id)).toEqual(["acp-npx", "acp-uvx", "acp-bin"]);

    const jsonOversized = await loadAcpRegistry({
      maxBytes: 128,
      fetcher: async () => ({
        ok: true,
        json: async () => sample,
      }),
    });
    expect(jsonOversized).toBe(KNOWN_ACP_AGENTS);

    const jsonTimeout = await loadAcpRegistry({
      timeoutMs: 40,
      fetcher: async () => ({
        ok: true,
        json: () => new Promise(() => {}),
      }),
    });
    expect(jsonTimeout).toBe(KNOWN_ACP_AGENTS);
  });
  it("cache round-trip via fetcher text, and >2MiB payload falls back", async () => {
    const dir = makeDir();
    const loaded = await loadAcpRegistry({
      cacheDir: dir,
      fetcher: async () => ({
        ok: true,
        json: async () => sample,
        text: async () => JSON.stringify(sample),
      }),
    });
    expect(loaded[0]?.id).toBe("acp-npx");
    const cached = await loadAcpRegistry({ cacheDir: dir, offline: true });
    expect(cached.map((e) => e.id)).toEqual(["acp-npx", "acp-uvx", "acp-bin"]);
    const big = await loadAcpRegistry({
      fetcher: async () => ({
        ok: true,
        json: async () => sample,
        text: async () => "x".repeat(2 * 1024 * 1024 + 1),
      }),
    });
    expect(big).toBe(KNOWN_ACP_AGENTS);
  });
  it("adapterForEntry rejects unverified registry commands without opt-in", () => {
    const parsed = parseAcpRegistryDocument(sample);
    expect(() => acpAdapterForEntry(parsed[2]!)).toThrow(/allowUnverifiedRegistryCommand/);
    expect(acpAdapterForEntry(parsed[2]!, { allowUnverifiedRegistryCommand: true }).id()).toBe(
      "acp-bin",
    );
    expect(acpAdapterForEntry(parsed[0]!).id()).toBe("acp-npx");
  });
});

describe("ACP wire protocol", () => {
  it("initialize uses clientCapabilities; MCP headers are an array; prompt params", () => {
    expect(buildAcpInitializeParams()).toEqual({
      protocolVersion: 1,
      clientInfo: { name: "pitchfork", version: "0.1.0" },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const [mcp] = buildAcpMcpServers(baseConfig().mcpServer) as {
      headers: { name: string; value: string }[];
    }[];
    expect(mcp).toEqual({
      type: "http",
      name: "pitchfork",
      url: "http://127.0.0.1:4770/mcp",
      headers: [{ name: "Authorization", value: "Bearer fk_test" }],
    });
    expect(buildAcpSessionPromptParams("s1", "hello").prompt).toEqual([
      { type: "text", text: "hello" },
    ]);
    const state = { accumulatedText: "" };
    expect(
      translateAcpSessionUpdate(
        {
          sessionId: "s1",
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "x" } },
        },
        state,
      ).events,
    ).toEqual([{ kind: "session_bound", nativeSessionId: "s1", restorable: true }]);
  });

  it("full turn: permission request with prompt id does not resolve prompt; allow_once selected; wire recorded", async () => {
    const dir = makeDir();
    const record = path.join(dir, "rec.json");
    process.env.FAKE_ACP_RECORD = record;
    try {
      const adapter = new AcpProviderAdapter({
        id: "acp-fake",
        command: { command: process.execPath, args: [writeFakeAcp(dir)] },
      });
      const seg = await adapter.startSegment(baseConfig());
      const events = await collectWithApproval(adapter, seg, "allow");
      expect(events.map((e) => e.kind)).toContain("interaction_requested");
      expect(events.some((e) => e.kind === "thinking_delta")).toBe(true);
      expect(
        events.some(
          (e) => e.kind === "text_delta" && (e as { text: string }).text.includes("USER-LEAK"),
        ),
      ).toBe(false);
      expect(events.at(-1)).toEqual({
        kind: "turn_completed",
        status: "completed",
        finalText: "Hi  done",
      });
      const rec = JSON.parse(fs.readFileSync(record, "utf8"));
      expect(rec.initialize.clientCapabilities).toBeDefined();
      expect(rec.initialize.capabilities).toBeUndefined();
      expect(rec.sessionNew.mcpServers[0].headers).toEqual([
        { name: "Authorization", value: "Bearer fk_test" },
      ]);
      expect(rec.permissionResponse).toEqual({
        outcome: { outcome: "selected", optionId: "allow-once" },
      });
      await adapter.stopSegment(seg, "release");
    } finally {
      delete process.env.FAKE_ACP_RECORD;
    }
  }, 15_000);

  it("allow_session picks allow_always and deny picks reject_once", async () => {
    const dir = makeDir();
    const record = path.join(dir, "rec.json");
    process.env.FAKE_ACP_RECORD = record;
    try {
      const adapter = new AcpProviderAdapter({
        id: "acp-fake",
        command: { command: process.execPath, args: [writeFakeAcp(dir)] },
      });
      const seg = await adapter.startSegment(baseConfig());
      await collectWithApproval(adapter, seg, "allow_session");
      expect(JSON.parse(fs.readFileSync(record, "utf8")).permissionResponse).toEqual({
        outcome: { outcome: "selected", optionId: "allow-always" },
      });
      await adapter.stopSegment(seg, "release");
    } finally {
      delete process.env.FAKE_ACP_RECORD;
    }
    const dir2 = makeDir();
    const adapter2 = new AcpProviderAdapter({
      id: "acp-fake",
      command: { command: process.execPath, args: [writeFakeAcp(dir2)] },
    });
    const seg2 = await adapter2.startSegment(baseConfig());
    const events = await collectWithApproval(adapter2, seg2, "deny");
    expect(events.at(-1)).toEqual({ kind: "turn_completed", status: "failed" });
    await adapter2.stopSegment(seg2, "release");
  }, 15_000);

  it("session/cancel is a notification (no id) and reports interrupted", async () => {
    const dir = makeDir();
    const record = path.join(dir, "rec.json");
    process.env.FAKE_ACP_RECORD = record;
    try {
      const adapter = new AcpProviderAdapter({
        id: "acp-fake",
        command: { command: process.execPath, args: [writeFakeAcp(dir)] },
      });
      const cfg = baseConfig();
      const seg = await adapter.resumeSegment(
        {
          id: cfg.segmentId,
          ownerId: "main",
          ordinal: 0,
          provider: "acp-fake",
          nativeSessionId: "acp_ses_1",
          host: "local",
          status: "active",
          startedAt: new Date().toISOString(),
        } as never,
        cfg,
      );
      const it = adapter
        .sendTurn(seg, { clientRequestId: "r1", text: "hi" })
        [Symbol.asyncIterator]();
      const first = await it.next();
      expect(first.done).toBe(false);
      await adapter.interruptTurn(seg);
      const rest: CanonicalEvent[] = [];
      for (;;) {
        const n = await it.next();
        if (n.done) break;
        rest.push(n.value);
      }
      expect(rest.at(-1)).toEqual(
        expect.objectContaining({ kind: "turn_completed", status: "interrupted" }),
      );
      expect(JSON.parse(fs.readFileSync(record, "utf8")).cancel.hasId).toBe(false);
      await adapter.stopSegment(seg, "release");
    } finally {
      delete process.env.FAKE_ACP_RECORD;
    }
  }, 15_000);

  it("clean EOF mid-prompt produces failed, never completed", async () => {
    const dir = makeDir();
    process.env.FAKE_ACP_EOF = "1";
    try {
      const adapter = new AcpProviderAdapter({
        id: "acp-fake",
        command: { command: process.execPath, args: [writeFakeAcp(dir)] },
      });
      const seg = await adapter.startSegment(baseConfig());
      const events: CanonicalEvent[] = [];
      for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r1", text: "hi" }))
        events.push(ev);
      expect(events.some((e) => e.kind === "error")).toBe(true);
      expect(events.at(-1)).toEqual({ kind: "turn_completed", status: "failed" });
      await adapter.stopSegment(seg, "release");
    } finally {
      delete process.env.FAKE_ACP_EOF;
    }
  }, 15_000);

  it("health handshakes and reports missing binary", async () => {
    const dir = makeDir();
    const ok = new AcpProviderAdapter({
      id: "acp-fake",
      command: { command: process.execPath, args: [writeFakeAcp(dir)] },
      runCli: async () => ({ ok: true, stdout: "1.0.0", stderr: "" }),
    });
    expect((await ok.health()).status).toBe("ready");
    expect(
      (
        await new AcpProviderAdapter({
          id: "acp-nope",
          command: { command: "definitely-not-a-real-acp-bin-xyz", args: [] },
        }).health()
      ).status,
    ).toBe("missing_executable");
    expect(resolveAcpEntry("acp-gemini", KNOWN_ACP_AGENTS)?.name).toBe("Gemini CLI");
  }, 15_000);

  it("rejects foreign and missing-sessionId permission requests without queuing", async () => {
    const dir = makeDir();
    const log = path.join(dir, "wire.jsonl");
    process.env.FAKE_ACP_MODE = "foreign_permission";
    process.env.FAKE_ACP_LOG = log;
    try {
      const adapter = new AcpProviderAdapter({
        id: "acp-fake",
        command: { command: process.execPath, args: [writeFakeAcp(dir)] },
      });
      const seg = await adapter.startSegment(baseConfig());
      const events: CanonicalEvent[] = [];
      for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r1", text: "hi" }))
        events.push(ev);
      expect(events.some((e) => e.kind === "interaction_requested")).toBe(false);
      expect(events.at(-1)).toEqual({ kind: "turn_completed", status: "completed" });
      const lines = fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { responseFor?: string; result?: unknown });
      expect(lines.find((l) => l.responseFor === "perm-foreign")?.result).toEqual({
        outcome: { outcome: "cancelled" },
      });
      expect(lines.find((l) => l.responseFor === "perm-missing-sid")?.result).toEqual({
        outcome: { outcome: "cancelled" },
      });
      await adapter.stopSegment(seg, "release");
    } finally {
      delete process.env.FAKE_ACP_MODE;
      delete process.env.FAKE_ACP_LOG;
    }
  }, 15_000);

  it("allow never upgrades to allow_always; allow_session downgrades to allow_once", async () => {
    const dir = makeDir();
    const record = path.join(dir, "rec.json");
    process.env.FAKE_ACP_MODE = "allow_always_only";
    process.env.FAKE_ACP_RECORD = record;
    try {
      const adapter = new AcpProviderAdapter({
        id: "acp-fake",
        command: { command: process.execPath, args: [writeFakeAcp(dir)] },
      });
      const seg = await adapter.startSegment(baseConfig());
      const events = await collectWithApproval(adapter, seg, "allow");
      expect(JSON.parse(fs.readFileSync(record, "utf8")).permissionResponse).toEqual({
        outcome: { outcome: "cancelled" },
      });
      expect(events.at(-1)).toEqual({ kind: "turn_completed", status: "failed" });
      await adapter.stopSegment(seg, "release");
    } finally {
      delete process.env.FAKE_ACP_MODE;
      delete process.env.FAKE_ACP_RECORD;
    }
    const dir2 = makeDir();
    const record2 = path.join(dir2, "rec.json");
    process.env.FAKE_ACP_MODE = "allow_once_only";
    process.env.FAKE_ACP_RECORD = record2;
    try {
      const adapter2 = new AcpProviderAdapter({
        id: "acp-fake",
        command: { command: process.execPath, args: [writeFakeAcp(dir2)] },
      });
      const seg2 = await adapter2.startSegment(baseConfig());
      await collectWithApproval(adapter2, seg2, "allow_session");
      expect(JSON.parse(fs.readFileSync(record2, "utf8")).permissionResponse).toEqual({
        outcome: { outcome: "selected", optionId: "allow-once" },
      });
      await adapter2.stopSegment(seg2, "release");
    } finally {
      delete process.env.FAKE_ACP_MODE;
      delete process.env.FAKE_ACP_RECORD;
    }
  }, 15_000);

  it("respawn clears pending interactions and re-attaches via initialize + session/load before prompt", async () => {
    const dir = makeDir();
    const log = path.join(dir, "wire.jsonl");
    const count = path.join(dir, "spawn-count");
    process.env.FAKE_ACP_MODE = "crash_with_perm";
    process.env.FAKE_ACP_LOG = log;
    process.env.FAKE_ACP_SPAWN_COUNT = count;
    try {
      const adapter = new AcpProviderAdapter({
        id: "acp-fake",
        command: { command: process.execPath, args: [writeFakeAcp(dir)] },
      });
      const seg = await adapter.startSegment(baseConfig());
      const firstEvents: CanonicalEvent[] = [];
      let staleInteractionId: string | undefined;
      for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r1", text: "first" })) {
        firstEvents.push(ev);
        if (ev.kind === "interaction_requested") staleInteractionId = ev.interactionId;
      }
      expect(staleInteractionId).toBeDefined();
      expect(
        firstEvents.some(
          (e) => e.kind === "interaction_cancelled" && e.interactionId === staleInteractionId,
        ),
      ).toBe(true);
      expect(firstEvents.at(-1)).toEqual({ kind: "turn_completed", status: "failed" });

      const secondEvents: CanonicalEvent[] = [];
      for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r2", text: "second" }))
        secondEvents.push(ev);
      expect(secondEvents.at(-1)).toEqual({
        kind: "turn_completed",
        status: "completed",
        finalText: "respawned",
      });
      // Stale permission resolution from dead process must be a no-op.
      await adapter.resolveInteraction(seg, staleInteractionId!, {
        kind: "approval",
        decision: "allow",
      });
      const lines = fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { spawnNum: number; method?: string; responseFor?: string });
      const respawnMethods = lines.filter((l) => l.spawnNum === 2 && l.method).map((l) => l.method);
      expect(respawnMethods).toEqual(["initialize", "session/load", "session/prompt"]);
      expect(lines.some((l) => l.responseFor === "perm-crash-1")).toBe(false);
      await adapter.stopSegment(seg, "release");
    } finally {
      delete process.env.FAKE_ACP_MODE;
      delete process.env.FAKE_ACP_LOG;
      delete process.env.FAKE_ACP_SPAWN_COUNT;
    }
  }, 15_000);

  it("respawn falls back to session/new and emits session_replaced when session/load fails", async () => {
    const dir = makeDir();
    const log = path.join(dir, "wire.jsonl");
    const count = path.join(dir, "spawn-count");
    process.env.FAKE_ACP_MODE = "fail_load_on_respawn";
    process.env.FAKE_ACP_LOG = log;
    process.env.FAKE_ACP_SPAWN_COUNT = count;
    try {
      const adapter = new AcpProviderAdapter({
        id: "acp-fake",
        command: { command: process.execPath, args: [writeFakeAcp(dir)] },
      });
      const seg = await adapter.startSegment(baseConfig());
      const first: CanonicalEvent[] = [];
      for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r1", text: "first" }))
        first.push(ev);
      expect(first.at(-1)).toEqual({ kind: "turn_completed", status: "failed" });

      const second: CanonicalEvent[] = [];
      for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r2", text: "second" }))
        second.push(ev);
      expect(second.some((e) => e.kind === "session_replaced")).toBe(true);
      expect(second.at(-1)).toEqual({
        kind: "turn_completed",
        status: "completed",
        finalText: "respawned",
      });
      const lines = fs
        .readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { spawnNum: number; method?: string });
      const respawnMethods = lines.filter((l) => l.spawnNum === 2 && l.method).map((l) => l.method);
      expect(respawnMethods).toEqual([
        "initialize",
        "session/load",
        "session/new",
        "session/prompt",
      ]);
      await adapter.stopSegment(seg, "release");
    } finally {
      delete process.env.FAKE_ACP_MODE;
      delete process.env.FAKE_ACP_LOG;
      delete process.env.FAKE_ACP_SPAWN_COUNT;
    }
  }, 15_000);

  it("respawn fails cleanly without session/prompt when session/new returns missing or empty sessionId", async () => {
    for (const mode of ["fail_load_missing_new", "fail_load_empty_new"] as const) {
      const dir = makeDir();
      const log = path.join(dir, "wire.jsonl");
      const count = path.join(dir, "spawn-count");
      process.env.FAKE_ACP_MODE = mode;
      process.env.FAKE_ACP_LOG = log;
      process.env.FAKE_ACP_SPAWN_COUNT = count;
      try {
        const adapter = new AcpProviderAdapter({
          id: "acp-fake",
          command: { command: process.execPath, args: [writeFakeAcp(dir)] },
        });
        const seg = await adapter.startSegment(baseConfig());
        const first: CanonicalEvent[] = [];
        for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r1", text: "first" }))
          first.push(ev);
        expect(first.at(-1)).toEqual({ kind: "turn_completed", status: "failed" });

        const second: CanonicalEvent[] = [];
        for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r2", text: "second" }))
          second.push(ev);
        expect(second.some((e) => e.kind === "session_replaced")).toBe(false);
        expect(second.some((e) => e.kind === "error")).toBe(true);
        expect(second.at(-1)).toEqual({ kind: "turn_completed", status: "failed" });

        const lines = fs
          .readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { spawnNum: number; method?: string });
        const respawnMethods = lines
          .filter((l) => l.spawnNum === 2 && l.method)
          .map((l) => l.method);
        expect(respawnMethods).toEqual(["initialize", "session/load", "session/new"]);
        await adapter.stopSegment(seg, "release");
      } finally {
        delete process.env.FAKE_ACP_MODE;
        delete process.env.FAKE_ACP_LOG;
        delete process.env.FAKE_ACP_SPAWN_COUNT;
      }
    }
  }, 15_000);

  it("startSegment and respawn recovery reject empty, padded, missing, and ASCII control-char sessionIds", async () => {
    const dir = makeDir();
    const fakeScript = writeFakeAcp(dir);
    for (const badSessionId of [
      "",
      " ",
      " lead",
      "trail ",
      "acp\tses",
      "acp\x1bses",
      "acp\x7fses",
      "acp\0ses",
      "acp\rses",
      "acp\nses",
    ]) {
      process.env.FAKE_ACP_SESSION_ID_JSON = JSON.stringify(badSessionId);
      try {
        const adapter = new AcpProviderAdapter({
          id: "acp-fake",
          command: { command: process.execPath, args: [fakeScript] },
        });
        await expect(adapter.startSegment(baseConfig())).rejects.toThrow(
          /missing or invalid sessionId/,
        );
      } finally {
        delete process.env.FAKE_ACP_SESSION_ID_JSON;
      }
    }

    for (const badSessionId of ["acp\tses", "acp\x1bses", "acp\x7fses"]) {
      const recoveryDir = makeDir();
      const log = path.join(recoveryDir, "wire.jsonl");
      const count = path.join(recoveryDir, "spawn-count");
      process.env.FAKE_ACP_MODE = "fail_load_on_respawn";
      process.env.FAKE_ACP_LOG = log;
      process.env.FAKE_ACP_SPAWN_COUNT = count;
      process.env.FAKE_ACP_RESPAWN_SESSION_ID_JSON = JSON.stringify(badSessionId);
      try {
        const adapter = new AcpProviderAdapter({
          id: "acp-fake",
          command: { command: process.execPath, args: [writeFakeAcp(recoveryDir)] },
        });
        const seg = await adapter.startSegment(baseConfig());
        const first: CanonicalEvent[] = [];
        for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r1", text: "first" }))
          first.push(ev);
        expect(first.at(-1)).toEqual({ kind: "turn_completed", status: "failed" });

        const second: CanonicalEvent[] = [];
        for await (const ev of adapter.sendTurn(seg, { clientRequestId: "r2", text: "second" }))
          second.push(ev);
        expect(second.some((e) => e.kind === "session_replaced")).toBe(false);
        expect(second.some((e) => e.kind === "error")).toBe(true);
        expect(second.at(-1)).toEqual({ kind: "turn_completed", status: "failed" });

        const lines = fs
          .readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l) as { spawnNum: number; method?: string });
        const respawnMethods = lines
          .filter((l) => l.spawnNum === 2 && l.method)
          .map((l) => l.method);
        expect(respawnMethods).toEqual(["initialize", "session/load", "session/new"]);
        await adapter.stopSegment(seg, "release");
      } finally {
        delete process.env.FAKE_ACP_MODE;
        delete process.env.FAKE_ACP_LOG;
        delete process.env.FAKE_ACP_SPAWN_COUNT;
        delete process.env.FAKE_ACP_RESPAWN_SESSION_ID_JSON;
      }
    }
  }, 30_000);
});
