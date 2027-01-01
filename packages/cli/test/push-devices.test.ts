import crypto from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  type ApnsChannelConfig,
  type ApnsDeliveryResult,
  createPushNotificationsExtension,
  redactDeviceToken,
  sendApnsPush,
  startPitchforkDaemon,
} from "@pitchfork/cli";
import { ProviderRegistry } from "@pitchfork/runtime";
import { afterEach, describe, expect, it } from "vitest";

const tempDirs: string[] = [];
const h2Servers: http2.Http2Server[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-push-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeTestApnsKey(): string {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

function writeKeyFile(dir: string, pem: string): string {
  const keyPath = path.join(dir, "AuthKey_TESTKEY123.p8");
  fs.writeFileSync(keyPath, pem, { encoding: "utf8", mode: 0o600 });
  return keyPath;
}

async function startMockH2Apns(
  handler: (
    reqPath: string,
    headers: http2.IncomingHttpHeaders,
  ) => {
    status: number;
    body?: Record<string, unknown>;
    apnsId?: string;
  },
): Promise<{ origin: string; hits: string[] }> {
  const hits: string[] = [];
  const server = http2.createServer();
  server.on("stream", (stream, headers) => {
    const reqPath = String(headers[":path"] ?? "");
    hits.push(reqPath);
    stream.resume();
    stream.on("end", () => {
      const reply = handler(reqPath, headers);
      const resHeaders: http2.OutgoingHttpHeaders = {
        ":status": reply.status,
        ...(reply.apnsId ? { "apns-id": reply.apnsId } : {}),
        ...(reply.body ? { "content-type": "application/json" } : {}),
      };
      stream.respond(resHeaders);
      stream.end(reply.body ? JSON.stringify(reply.body) : undefined);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  h2Servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, hits };
}

afterEach(async () => {
  while (h2Servers.length > 0) {
    const s = h2Servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("APNs device auto-registration, provider setup, and HTTP/2 fallback", () => {
  it("handles pending registration, idempotent upsert, apns-setup auto-activation, redaction, delete, and test push", async () => {
    const dir = makeTempDir();
    const keyPem = makeTestApnsKey();
    const keyPath = writeKeyFile(dir, keyPem);
    const pemMarker = keyPem.split("\n")[1]!.slice(0, 24);
    const apiToken = "test-push-bearer-token";

    const sentCalls: Array<{
      cfg: ApnsChannelConfig;
      payload: { title: string; body: string; severity: string };
    }> = [];
    const unregisterNext = new Set<string>();

    const pushExt = createPushNotificationsExtension({
      sendApns: async (cfg, payload): Promise<ApnsDeliveryResult> => {
        sentCalls.push({ cfg, payload });
        if (unregisterNext.has(cfg.deviceToken)) {
          return {
            ok: false,
            status: 410,
            reason: "Unregistered",
            unregistered: true,
            resolvedEnvironment: "production",
          };
        }
        return {
          ok: true,
          status: 200,
          apnsId: "apns-test-id-1",
          unregistered: false,
          resolvedEnvironment: cfg.environment === "development" ? "development" : "production",
        };
      },
    });

    const daemon = await startPitchforkDaemon({
      config: {
        dataDir: dir,
        host: "127.0.0.1",
        port: 0,
        apiToken,
        defaultProvider: "mock",
        sshHosts: [],
        daemonLogPath: path.join(dir, "fkd.log"),
        socketPath: path.join(dir, "fkd.sock"),
      },
      providers: new ProviderRegistry(),
      loadBuiltinExtensions: false,
      loadUserExtensions: false,
      extensions: [pushExt],
    });

    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const headers = {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    };

    try {
      // Seed vault with loose perms to confirm apns-setup tightens mode to 0o600.
      const vaultPath = path.join(dir, "ext", "push-notifications", "apns-keys.json");
      fs.mkdirSync(path.dirname(vaultPath), { recursive: true });
      fs.writeFileSync(vaultPath, "{}\n", { encoding: "utf8", mode: 0o644 });

      // 1. Validation errors on POST /api/v1/push/devices
      const badTokenRes = await fetch(`${baseUrl}/api/v1/push/devices`, {
        method: "POST",
        headers,
        body: JSON.stringify({ deviceToken: "not-a-hex-token!", platform: "ios" }),
      });
      expect(badTokenRes.status).toBe(400);

      const badPlatformRes = await fetch(`${baseUrl}/api/v1/push/devices`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          deviceToken: "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899",
          platform: "android",
        }),
      });
      expect(badPlatformRes.status).toBe(400);

      // 2. Register device BEFORE apns-setup
      const rawToken1 = "ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789";
      const reg1Res = await fetch(`${baseUrl}/api/v1/push/devices`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          deviceToken: rawToken1,
          platform: "ios",
          bundleId: "com.example.pitchfork",
          name: "Test Phone",
        }),
      });
      expect(reg1Res.status).toBe(200);
      const reg1 = (await reg1Res.json()) as Record<string, unknown>;
      expect(reg1["ok"]).toBe(true);
      expect(reg1["registered"]).toBe(true);
      expect(reg1["active"]).toBe(false);
      expect(reg1["apnsConfigured"]).toBe(false);
      expect(reg1["message"]).toContain("fk notify apns-setup");
      expect(reg1["token"]).toBe(redactDeviceToken(rawToken1.toLowerCase()));
      expect(JSON.stringify(reg1)).not.toContain(rawToken1.toLowerCase());

      // 3. Re-register same token (lowercase hex) -> idempotent upsert, no duplicate
      const reg1DupRes = await fetch(`${baseUrl}/api/v1/push/devices`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          deviceToken: rawToken1.toLowerCase(),
          platform: "ios",
          bundleId: "com.example.pitchfork.v2",
          name: "Test Phone Updated",
        }),
      });
      const reg1Dup = (await reg1DupRes.json()) as Record<string, unknown>;
      expect(reg1Dup["channelId"]).toBe(reg1["channelId"]);
      expect(reg1Dup["updated"]).toBe(true);

      // 4. Test push before apns-setup returns clean unconfigured result
      const testUnconfRes = await fetch(`${baseUrl}/api/v1/push/test`, {
        method: "POST",
        headers,
        body: "{}",
      });
      expect(testUnconfRes.status).toBe(200);
      const testUnconf = (await testUnconfRes.json()) as Record<string, unknown>;
      expect(testUnconf["ok"]).toBe(false);
      expect(testUnconf["delivered"]).toBe(0);
      expect(testUnconf["apnsConfigured"]).toBe(false);

      // 5. Invalid .p8 key fails cleanly without leaking key content
      const badKeyPath = path.join(dir, "bad.p8");
      fs.writeFileSync(badKeyPath, "NOT_A_REAL_KEY_SECRET_CONTENT", "utf8");
      const badSetupRes = await fetch(`${baseUrl}/api/v1/ext/push-notifications/commands/notify`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          args: ["apns-setup", "--key", badKeyPath, "--key-id", "K1", "--team-id", "T1"],
        }),
      });
      expect(badSetupRes.status).toBeGreaterThanOrEqual(400);
      const badSetupText = await badSetupRes.text();
      expect(badSetupText).not.toContain("NOT_A_REAL_KEY_SECRET_CONTENT");

      // 6. Run fk notify apns-setup -> stores key with 0o600 and auto-activates saved device!
      const setupRes = await fetch(`${baseUrl}/api/v1/ext/push-notifications/commands/notify`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          args: [
            "apns-setup",
            "--key",
            keyPath,
            "--key-id",
            "TESTKEY123",
            "--team-id",
            "TEAM123456",
            "--bundle",
            "com.example.default",
          ],
        }),
      });
      expect(setupRes.status).toBe(200);
      const setupOut = (await setupRes.json()) as { ok: boolean; output: string };
      expect(setupOut.ok).toBe(true);
      expect(setupOut.output).toContain("Activated 1 device(s)");
      expect(setupOut.output).not.toContain(pemMarker);
      expect(setupOut.output).not.toContain("BEGIN PRIVATE KEY");

      const vaultMode = fs.statSync(vaultPath).mode & 0o777;
      expect(vaultMode).toBe(0o600);

      // 7. Register a second device AFTER apns-setup without bundleId -> uses provider default bundle!
      const rawToken2 = "1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff";
      const reg2Res = await fetch(`${baseUrl}/api/v1/push/devices`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          deviceToken: rawToken2,
          platform: "ios",
          sandbox: true,
        }),
      });
      const reg2 = (await reg2Res.json()) as Record<string, unknown>;
      expect(reg2["ok"]).toBe(true);
      expect(reg2["active"]).toBe(true);
      expect(reg2["apnsConfigured"]).toBe(true);
      expect(reg2["bundleId"]).toBe("com.example.default");
      expect(reg2["environment"]).toBe("development");

      // 8. GET /api/v1/push/devices redacts tokens and never leaks PEM
      const listRes = await fetch(`${baseUrl}/api/v1/push/devices`, { headers });
      expect(listRes.status).toBe(200);
      const listRaw = await listRes.text();
      expect(listRaw).not.toContain(pemMarker);
      expect(listRaw).not.toContain("BEGIN PRIVATE KEY");
      expect(listRaw).not.toContain(rawToken1.toLowerCase());
      expect(listRaw).not.toContain(rawToken2.toLowerCase());

      const listBody = JSON.parse(listRaw) as {
        apnsConfigured: boolean;
        devices: Array<Record<string, unknown>>;
      };
      expect(listBody.apnsConfigured).toBe(true);
      expect(listBody.devices).toHaveLength(2);
      const d1 = listBody.devices.find((d) => d["channelId"] === reg1["channelId"])!;
      expect(d1["bundleId"]).toBe("com.example.pitchfork.v2");
      expect(d1["environment"]).toBe("auto");
      expect(d1["active"]).toBe(true);
      expect(d1["token"]).toBe("abcdef...456789");

      // 9. Backward-compatible fk notify apns-add still works
      const legacyToken = "9999888877776666555544443333222211110000ffffeeeeddddccccbbbbaaaa";
      const legacyRes = await fetch(`${baseUrl}/api/v1/ext/push-notifications/commands/notify`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          args: [
            "apns-add",
            "legacy-phone",
            "--key",
            keyPath,
            "--key-id",
            "LEGKEY1234",
            "--team-id",
            "LEGTEAM123",
            "--bundle",
            "com.example.legacy",
            "--device",
            legacyToken,
          ],
        }),
      });
      expect(legacyRes.status).toBe(200);
      const legacyOut = (await legacyRes.json()) as { ok: boolean; output: string };
      expect(legacyOut.ok).toBe(true);

      // 10. POST /api/v1/push/test delivers to targeted deviceToken only
      const testOneRes = await fetch(`${baseUrl}/api/v1/push/test`, {
        method: "POST",
        headers,
        body: JSON.stringify({ deviceToken: rawToken1 }),
      });
      expect(testOneRes.status).toBe(200);
      const testOneRaw = await testOneRes.text();
      expect(testOneRaw).not.toContain(rawToken1.toLowerCase());
      expect(testOneRaw).not.toContain(pemMarker);
      const testOne = JSON.parse(testOneRaw) as {
        ok: boolean;
        delivered: number;
        results: Array<Record<string, unknown>>;
      };
      expect(testOne.ok).toBe(true);
      expect(testOne.delivered).toBe(1);
      expect(testOne.results[0]?.["token"]).toBe("abcdef...456789");
      expect(sentCalls).toHaveLength(1);
      expect(sentCalls[0]!.payload).toEqual(
        expect.objectContaining({
          title: "Pitchfork",
          body: "Push notifications are connected.",
          severity: "info",
        }),
      );
      expect(sentCalls[0]!.cfg.environment).toBe("auto");
      expect(sentCalls[0]!.cfg.autoFallback).toBe(true);

      // 11. POST /api/v1/push/test with no filter delivers to all active APNs devices
      const testAllRes = await fetch(`${baseUrl}/api/v1/push/test`, {
        method: "POST",
        headers,
        body: "{}",
      });
      const testAll = (await testAllRes.json()) as { ok: boolean; delivered: number };
      expect(testAll.ok).toBe(true);
      expect(testAll.delivered).toBe(3);

      // 12. Unregistered device gets disabled on test push
      unregisterNext.add(rawToken2.toLowerCase());
      const testUnregRes = await fetch(`${baseUrl}/api/v1/push/test`, {
        method: "POST",
        headers,
        body: JSON.stringify({ deviceToken: rawToken2 }),
      });
      const testUnreg = (await testUnregRes.json()) as {
        ok: boolean;
        delivered: number;
        results: Array<{ unregistered: boolean }>;
      };
      expect(testUnreg.ok).toBe(false);
      expect(testUnreg.delivered).toBe(0);
      expect(testUnreg.results[0]?.unregistered).toBe(true);

      // 13. DELETE /api/v1/push/devices/:token removes cleanly without removing provider config
      const delRes = await fetch(`${baseUrl}/api/v1/push/devices/${rawToken1}`, {
        method: "DELETE",
        headers,
      });
      expect(delRes.status).toBe(200);
      const delBody = (await delRes.json()) as { ok: boolean; deleted: boolean };
      expect(delBody.ok).toBe(true);
      expect(delBody.deleted).toBe(true);

      const delMissingRes = await fetch(`${baseUrl}/api/v1/push/devices/${rawToken1}`, {
        method: "DELETE",
        headers,
      });
      expect(delMissingRes.status).toBe(404);

      const afterList = (await (
        await fetch(`${baseUrl}/api/v1/push/devices`, { headers })
      ).json()) as { apnsConfigured: boolean; devices: Array<Record<string, unknown>> };
      expect(afterList.apnsConfigured).toBe(true);
      expect(afterList.devices.some((d) => d["channelId"] === reg1["channelId"])).toBe(false);
      const vaultAfter = JSON.parse(fs.readFileSync(vaultPath, "utf8")) as Record<string, unknown>;
      expect(vaultAfter).toHaveProperty("provider:apns");
      expect(vaultAfter).not.toHaveProperty(String(reg1["channelId"]));

      // 14. fk notify list and apns-status never leak PEM or full tokens
      const listCmdRes = await fetch(`${baseUrl}/api/v1/ext/push-notifications/commands/notify`, {
        method: "POST",
        headers,
        body: JSON.stringify({ args: ["list"] }),
      });
      const listCmdOut = (await listCmdRes.json()) as { output: string };
      expect(listCmdOut.output).not.toContain(pemMarker);
      expect(listCmdOut.output).not.toContain(rawToken2);

      const statusCmdRes = await fetch(`${baseUrl}/api/v1/ext/push-notifications/commands/notify`, {
        method: "POST",
        headers,
        body: JSON.stringify({ args: ["apns-status"] }),
      });
      const statusCmdOut = (await statusCmdRes.json()) as { output: string };
      expect(statusCmdOut.output).toContain("TESTKEY123");
      expect(statusCmdOut.output).not.toContain(pemMarker);
    } finally {
      await daemon.close();
    }
  });

  it("retries alternate APNs HTTP/2 host on 400 BadDeviceToken / DeviceTokenNotForTopic when allowed", async () => {
    const keyPem = makeTestApnsKey();
    const baseCfg: ApnsChannelConfig = {
      keyPem,
      keyId: "KEY1234567",
      teamId: "TEAM123456",
      bundleId: "com.example.pitchfork",
      deviceToken: "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899",
      environment: "auto",
      autoFallback: true,
    };
    const payload = { title: "Pitchfork", body: "Hello", severity: "info" as const };

    // Case 1: auto tries prod -> 400 BadDeviceToken -> retries sandbox -> 200 OK
    const prod1 = await startMockH2Apns(() => ({
      status: 400,
      body: { reason: "BadDeviceToken" },
    }));
    const sandbox1 = await startMockH2Apns(() => ({
      status: 200,
      apnsId: "sandbox-ok-1",
    }));
    const r1 = await sendApnsPush(baseCfg, payload, prod1.origin, sandbox1.origin);
    expect(r1.ok).toBe(true);
    expect(r1.status).toBe(200);
    expect(r1.unregistered).toBe(false);
    expect(r1.resolvedEnvironment).toBe("development");
    expect(r1.retriedEnvironment).toBe(true);
    expect(prod1.hits).toHaveLength(1);
    expect(sandbox1.hits).toHaveLength(1);

    // Case 2: production default fallback retries on 400 DeviceTokenNotForTopic
    const prod2 = await startMockH2Apns(() => ({
      status: 400,
      body: { reason: "DeviceTokenNotForTopic" },
    }));
    const sandbox2 = await startMockH2Apns(() => ({
      status: 200,
      apnsId: "sandbox-ok-2",
    }));
    const r2 = await sendApnsPush(
      { ...baseCfg, environment: "production", autoFallback: undefined },
      payload,
      prod2.origin,
      sandbox2.origin,
    );
    expect(r2.ok).toBe(true);
    expect(r2.resolvedEnvironment).toBe("development");
    expect(r2.retriedEnvironment).toBe(true);

    // Case 3: development with autoFallback=true retries production
    const sandbox3 = await startMockH2Apns(() => ({
      status: 400,
      body: { reason: "BadDeviceToken" },
    }));
    const prod3 = await startMockH2Apns(() => ({
      status: 200,
      apnsId: "prod-ok-3",
    }));
    const r3 = await sendApnsPush(
      { ...baseCfg, environment: "development", autoFallback: true },
      payload,
      sandbox3.origin,
      prod3.origin,
    );
    expect(r3.ok).toBe(true);
    expect(r3.resolvedEnvironment).toBe("production");
    expect(r3.retriedEnvironment).toBe(true);

    // Case 4: autoFallback=false does NOT retry alternate host
    const prod4 = await startMockH2Apns(() => ({
      status: 400,
      body: { reason: "BadDeviceToken" },
    }));
    const sandbox4 = await startMockH2Apns(() => ({
      status: 200,
    }));
    const r4 = await sendApnsPush(
      { ...baseCfg, environment: "production", autoFallback: false },
      payload,
      prod4.origin,
      sandbox4.origin,
    );
    expect(r4.ok).toBe(false);
    expect(r4.unregistered).toBe(true);
    expect(sandbox4.hits).toHaveLength(0);

    // Case 5: 410 Unregistered does NOT retry alternate host
    const prod5 = await startMockH2Apns(() => ({
      status: 410,
      body: { reason: "Unregistered" },
    }));
    const sandbox5 = await startMockH2Apns(() => ({
      status: 200,
    }));
    const r5 = await sendApnsPush(baseCfg, payload, prod5.origin, sandbox5.origin);
    expect(r5.ok).toBe(false);
    expect(r5.unregistered).toBe(true);
    expect(sandbox5.hits).toHaveLength(0);
  });
});
