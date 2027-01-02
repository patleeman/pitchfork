import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);

interface VisualQaModule {
  LIVE_PROBE_PATH: string;
  resolveLiveProbeUrl: (baseUrl: string) => string;
  probeLiveDaemon: (
    baseUrl: string,
    token?: string,
  ) => Promise<{ ok: boolean; status: number; error?: string }>;
}

const VISUAL_QA_SPECIFIER = "../scripts/visual-qa.mjs";

async function loadVisualQa(): Promise<VisualQaModule> {
  return (await import(/* @vite-ignore */ VISUAL_QA_SPECIFIER)) as VisualQaModule;
}

const servers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop();
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("visual-qa live daemon health probe", () => {
  it("targets /api/v1/status and strips trailing slashes cleanly", async () => {
    const { LIVE_PROBE_PATH, resolveLiveProbeUrl } = await loadVisualQa();
    expect(LIVE_PROBE_PATH).toBe("/api/v1/status");
    expect(resolveLiveProbeUrl("http://127.0.0.1:43355")).toBe(
      "http://127.0.0.1:43355/api/v1/status",
    );
    expect(resolveLiveProbeUrl("http://127.0.0.1:43355///")).toBe(
      "http://127.0.0.1:43355/api/v1/status",
    );
  });

  it("succeeds against /api/v1/status even when /api/v1/health returns 404", async () => {
    const { probeLiveDaemon } = await loadVisualQa();
    const seenUrls: string[] = [];
    const seenAuth: Array<string | undefined> = [];

    const server = http.createServer((req, res) => {
      seenUrls.push(req.url ?? "");
      seenAuth.push(req.headers.authorization);
      if (req.url === "/api/v1/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });
    servers.push(server);

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const res = await probeLiveDaemon(`http://127.0.0.1:${port}/`, "test-bearer-token");
    expect(res).toEqual({ ok: true, status: 200 });
    expect(seenUrls).toEqual(["/api/v1/status"]);
    expect(seenAuth).toEqual(["Bearer test-bearer-token"]);
  });

  it("invokes CLI --help when executed through a symlinked path", async () => {
    const scriptPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../scripts/visual-qa.mjs",
    );
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-qa-symlink-"));
    tempDirs.push(tmpDir);
    const linkPath = path.join(tmpDir, "visual-qa-link.mjs");
    fs.symlinkSync(scriptPath, linkPath);

    const { stdout } = await execFileAsync(process.execPath, [linkPath, "--help"]);
    expect(stdout).toContain("Usage: node scripts/visual-qa.mjs");
    expect(stdout).toContain("--mode <stress|live>");
  });
});
