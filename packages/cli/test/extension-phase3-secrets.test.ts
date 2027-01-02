import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ExtensionHost,
  PitchforkMcpServer,
  PitchforkRuntime,
  ProviderRegistry,
  resolveRuntimeConfig,
} from "@pitchfork/runtime";
import { openDataStore } from "@pitchfork/store";
import { GitWikiStore } from "@pitchfork/wiki";
import { describe, expect, it } from "vitest";
import { loadDaemonConfig, startPitchforkDaemon } from "../src/index.js";
import { SettingsStore } from "../src/settings.js";

describe("Phase 3 extension secret: true settings isolation", () => {
  it("isolates secret: true fields across settings.update, setPath, writeRawText, read, and readRawText", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-p3-sec-"));
    const settings = new SettingsStore(tmp);
    const store = openDataStore(tmp);
    const wiki = new GitWikiStore(path.join(tmp, "wiki"));
    const providers = new ProviderRegistry();
    const runtime = new PitchforkRuntime({
      store,
      wiki,
      providers,
      config: resolveRuntimeConfig({
        defaultProvider: "fake",
        worktreeRoot: path.join(tmp, "worktrees"),
      }),
    });
    const mcp = new PitchforkMcpServer(runtime);
    const extensions = new ExtensionHost({ runtime, mcp, dataDir: tmp, settings });

    try {
      let getSettingsFn!: () => Record<string, unknown>;
      await extensions.register(
        {
          id: "sec-ext",
          name: "Secret Ext",
          version: "1.0.0",
          description: "Secret storage test",
          setup(api) {
            api.settings.define([
              {
                key: "apiKey",
                label: "API Key",
                description: "Private key",
                type: "string",
                default: "",
                secret: true,
              },
              {
                key: "endpoint",
                label: "Endpoint",
                description: "Public URL",
                type: "string",
                default: "https://example.com",
              },
            ]);
            api.settings.update({ apiKey: "super-secret-value-123", endpoint: "https://ok.test" });
            getSettingsFn = () => api.settings.get();
          },
        },
        { source: "user", trusted: false, capabilities: ["settings:own"] },
      );

      expect(getSettingsFn()["apiKey"]).toBe("super-secret-value-123");
      expect(getSettingsFn()["endpoint"]).toBe("https://ok.test");

      const secretFile = path.join(tmp, "ext", "sec-ext", "secrets.json");
      expect(fs.existsSync(secretFile)).toBe(true);
      expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(secretFile, "utf8")).toContain("super-secret-value-123");

      // General SettingsStore.update() routes secret to secrets.json, NEVER settings.json
      settings.update({
        extensions: {
          "sec-ext": { apiKey: "via-general-update", endpoint: "https://two.test" },
        },
      });
      expect(getSettingsFn()["apiKey"]).toBe("via-general-update");
      expect(fs.readFileSync(settings.filePath, "utf8")).not.toContain("via-general-update");
      expect(fs.readFileSync(settings.filePath, "utf8")).not.toContain("apiKey");

      // SettingsStore.setPath() routes secret to secrets.json, NEVER settings.json
      const pathRes = settings.setPath("extensions.sec-ext.apiKey", "via-set-path");
      expect(pathRes.value).toBeUndefined();
      expect(getSettingsFn()["apiKey"]).toBe("via-set-path");
      expect(fs.readFileSync(settings.filePath, "utf8")).not.toContain("via-set-path");

      // SettingsStore.writeRawText() strips secret and routes to secrets.json
      const rawOut = settings.writeRawText(
        JSON.stringify({
          extensions: {
            "sec-ext": { apiKey: "via-raw-write", endpoint: "https://raw.test" },
          },
        }),
      );
      expect(getSettingsFn()["apiKey"]).toBe("via-raw-write");
      expect(rawOut.raw).not.toContain("via-raw-write");
      expect(JSON.stringify(rawOut.settings)).not.toContain("via-raw-write");
      expect(JSON.stringify(rawOut.resolved)).not.toContain("via-raw-write");
      expect(fs.readFileSync(settings.filePath, "utf8")).not.toContain("via-raw-write");

      // Even if a secret is written directly onto disk in settings.json, read() and readRawText() strip it!
      fs.writeFileSync(
        settings.filePath,
        JSON.stringify({
          extensions: { "sec-ext": { apiKey: "disk-injected-secret", endpoint: "https://d.test" } },
        }),
        "utf8",
      );
      expect(settings.readRawText()).not.toContain("disk-injected-secret");
      expect(JSON.stringify(settings.read())).not.toContain("disk-injected-secret");
      expect(JSON.stringify(settings.readResolved())).not.toContain("disk-injected-secret");

      // Direct updateExtensionSettings() still rejects secret keys
      expect(() => settings.updateExtensionSettings("sec-ext", { apiKey: "leak" })).toThrow(
        /secret/,
      );

      // Fail-closed: secret write for schema WITHOUT a registered sink throws instead of persisting!
      settings.registerExtensionSchema("orphan-ext", "Orphan", "No sink", [
        {
          key: "token",
          label: "Token",
          description: "Secret",
          type: "string",
          default: "",
          secret: true,
        },
      ]);
      expect(() =>
        settings.update({ extensions: { "orphan-ext": { token: "must-not-write" } } }),
      ).toThrow(/secret/);
      expect(() =>
        settings.writeRawText(
          JSON.stringify({ extensions: { "orphan-ext": { token: "must-not-write" } } }),
        ),
      ).toThrow(/secret/);
      expect(fs.readFileSync(settings.filePath, "utf8")).not.toContain("must-not-write");
    } finally {
      await extensions.stopAll();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("never leaks secret: true settings via HTTP GET/PUT /api/v1/settings/raw or PATCH /api/v1/settings", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-p3-sec-http-"));
    const cfg = loadDaemonConfig({ dataDir: tmp, host: "127.0.0.1", port: 0, apiToken: "tok" });
    const daemon = await startPitchforkDaemon({ config: cfg });
    const headers = {
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    };
    try {
      await daemon.extensions.register(
        {
          id: "http-sec-ext",
          name: "HTTP Secret Ext",
          version: "1.0.0",
          description: "HTTP secret check",
          setup(api) {
            api.settings.define([
              {
                key: "apiKey",
                label: "API Key",
                description: "Secret",
                type: "string",
                default: "",
                secret: true,
              },
              {
                key: "mode",
                label: "Mode",
                description: "Public",
                type: "string",
                default: "on",
              },
            ]);
          },
        },
        { source: "user", trusted: false, capabilities: ["settings:own"] },
      );

      const patchRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          extensions: { "http-sec-ext": { apiKey: "http-secret-999", mode: "fast" } },
        }),
      });
      expect(patchRes.status).toBe(200);
      expect(await patchRes.text()).not.toContain("http-secret-999");

      const putRawRes = await fetch(`${daemon.baseUrl}/api/v1/settings/raw`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          raw: JSON.stringify({
            extensions: { "http-sec-ext": { apiKey: "raw-http-secret-888", mode: "safe" } },
          }),
        }),
      });
      expect(putRawRes.status).toBe(200);
      expect(await putRawRes.text()).not.toContain("raw-http-secret-888");

      const getRawRes = await fetch(`${daemon.baseUrl}/api/v1/settings/raw`, { headers });
      expect(getRawRes.status).toBe(200);
      expect(await getRawRes.text()).not.toContain("raw-http-secret-888");

      const getRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, { headers });
      expect(getRes.status).toBe(200);
      expect(await getRes.text()).not.toContain("raw-http-secret-888");

      const secretFile = path.join(tmp, "ext", "http-sec-ext", "secrets.json");
      expect(fs.statSync(secretFile).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(secretFile, "utf8")).toContain("raw-http-secret-888");
      expect(fs.readFileSync(path.join(tmp, "settings.json"), "utf8")).not.toContain(
        "raw-http-secret-888",
      );

      // Malformed JSONC where syntax error occurs RIGHT on the secret token MUST fail closed
      // with a static sanitized error (zero raw parser error text or secret token echoed).
      fs.writeFileSync(
        path.join(tmp, "settings.json"),
        `{\n  "extensions": { "http-sec-ext": { "apiKey": malformed-secret-777 } }\n}`,
        "utf8",
      );
      const malformedRes = await fetch(`${daemon.baseUrl}/api/v1/settings/raw`, { headers });
      expect(malformedRes.status).toBe(409);
      const malformedBody = await malformedRes.text();
      expect(malformedBody).not.toContain("malformed-secret-777");
      expect(malformedBody).toContain("invalid JSONC");
    } finally {
      await daemon.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
