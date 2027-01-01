import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadDaemonConfig, startPitchforkDaemon } from "@pitchfork/cli";
import { ProviderRegistry } from "@pitchfork/runtime";
import { MockProviderAdapter } from "@pitchfork/runtime/testing";
import { afterEach, describe, expect, it } from "vitest";
import { languageForFilePath } from "../src/files-api.js";

const API_TOKEN = "test-files-token";

interface TestContext {
  dataDir: string;
  workDir: string;
  baseUrl: string;
  close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function setupDaemon(): Promise<TestContext> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pitchfork-files-api-"));
  const dataDir = path.join(root, "data");
  const workDir = path.join(root, "work");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const providers = new ProviderRegistry();
  providers.register(new MockProviderAdapter("mock"));
  const daemon = await startPitchforkDaemon({
    config: loadDaemonConfig({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      apiToken: API_TOKEN,
      defaultProvider: "mock",
    }),
    providers,
  });

  const close = async () => {
    await daemon.close();
    fs.rmSync(root, { recursive: true, force: true });
  };
  cleanups.push(close);

  return { dataDir, workDir, baseUrl: daemon.baseUrl, close };
}

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${API_TOKEN}`,
    ...extra,
  };
}

describe("GET/PUT /api/v1/files", () => {
  it("maps supported file extensions to languages", () => {
    const cases: ReadonlyArray<[string, string]> = [
      ["a.ts", "typescript"],
      ["a.tsx", "tsx"],
      ["a.js", "javascript"],
      ["a.jsx", "jsx"],
      ["a.mjs", "javascript"],
      ["a.cjs", "javascript"],
      ["a.json", "json"],
      ["a.jsonc", "jsonc"],
      ["a.md", "markdown"],
      ["a.mdx", "mdx"],
      ["a.rs", "rust"],
      ["a.py", "python"],
      ["a.swift", "swift"],
      ["a.sh", "shell"],
      ["a.bash", "bash"],
      ["a.zsh", "zsh"],
      ["a.css", "css"],
      ["a.html", "html"],
      ["a.yml", "yaml"],
      ["a.yaml", "yaml"],
      ["a.toml", "toml"],
      ["a.sql", "sql"],
      ["a.c", "c"],
      ["a.cpp", "cpp"],
      ["a.h", "c"],
      ["a.hpp", "cpp"],
      ["a.hip", "cpp"],
      ["a.cu", "cuda"],
      ["a.go", "go"],
      ["a.txt", "text"],
    ];
    for (const [name, expected] of cases) {
      expect(languageForFilePath(name)).toBe(expected);
    }
  });

  it("reads a text file with metadata and enforces auth and path validation", async () => {
    const ctx = await setupDaemon();
    const filePath = path.join(ctx.workDir, "hello.ts");
    const content = 'export const greeting = "hello";\nexport const answer = 42;\n';
    fs.writeFileSync(filePath, content, "utf8");
    const diskStat = fs.statSync(filePath);

    // Requires auth
    const unauthRes = await fetch(
      `${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(filePath)}`,
    );
    expect(unauthRes.status).toBe(401);

    // Rejects missing / relative / NUL-byte paths
    expect((await fetch(`${ctx.baseUrl}/api/v1/files`, { headers: authHeaders() })).status).toBe(
      400,
    );
    expect(
      (
        await fetch(`${ctx.baseUrl}/api/v1/files?path=relative/file.ts`, {
          headers: authHeaders(),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent("/tmp/bad\0path")}`, {
          headers: authHeaders(),
        })
      ).status,
    ).toBe(400);

    // Valid text read
    const res = await fetch(`${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(filePath)}`, {
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      path: path.resolve(filePath),
      name: "hello.ts",
      language: "typescript",
      content,
      lineCount: 3,
      sizeBytes: diskStat.size,
      mtimeMs: Math.floor(diskStat.mtimeMs),
      binary: false,
      readonly: false,
    });
    expect(body["resolvedTarget"]).toBeUndefined();
  });

  it("resolves Pitchfork Page, Wiki, and Design files to native targets", async () => {
    const ctx = await setupDaemon();

    // 1. Create a Page via API and read its file path
    const createPageRes = await fetch(`${ctx.baseUrl}/api/v1/pages/pagesCreate`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        title: "Architecture Notes",
        body: "# Architecture\n\nDetails here.\n",
        folder: "specs",
      }),
    });
    expect(createPageRes.status).toBe(200);
    const createdPage = (await createPageRes.json()) as {
      id: string;
      title: string;
      absolutePath: string;
    };

    const pageFileRes = await fetch(
      `${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(createdPage.absolutePath)}`,
      { headers: authHeaders() },
    );
    expect(pageFileRes.status).toBe(200);
    const pageFileBody = (await pageFileRes.json()) as Record<string, unknown>;
    expect(pageFileBody["language"]).toBe("markdown");
    expect(pageFileBody["binary"]).toBe(false);
    expect(pageFileBody["resolvedTarget"]).toEqual({
      kind: "page",
      id: createdPage.id,
      title: createdPage.title,
    });

    // 2. Write a Wiki node and read its file path
    const wikiWriteRes = await fetch(`${ctx.baseUrl}/api/v1/wiki/node`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        path: "/domains/sample-craft.md",
        content: [
          "---",
          "title: Sample Craft",
          "summary: Shared craft notes.",
          "involvement: check-in",
          "---",
          "",
          "## Rules",
          "- Keep test fixtures generic.",
          "",
        ].join("\n"),
        reason: "Add test wiki node",
      }),
    });
    expect(wikiWriteRes.status).toBe(200);
    const wikiAbsPath = path.join(ctx.dataDir, "wiki", "domains", "sample-craft.md");
    const wikiFileRes = await fetch(
      `${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(wikiAbsPath)}`,
      { headers: authHeaders() },
    );
    expect(wikiFileRes.status).toBe(200);
    const wikiFileBody = (await wikiFileRes.json()) as Record<string, unknown>;
    expect(wikiFileBody["language"]).toBe("markdown");
    expect(wikiFileBody["resolvedTarget"]).toEqual({
      kind: "wiki",
      path: "/domains/sample-craft.md",
    });

    // .git internal files inside wiki should not resolve as wiki targets
    const wikiGitHead = path.join(ctx.dataDir, "wiki", ".git", "HEAD");
    if (fs.existsSync(wikiGitHead)) {
      const gitHeadRes = await fetch(
        `${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(wikiGitHead)}`,
        { headers: authHeaders() },
      );
      expect(gitHeadRes.status).toBe(200);
      const gitHeadBody = (await gitHeadRes.json()) as Record<string, unknown>;
      expect(gitHeadBody["resolvedTarget"]).toBeUndefined();
    }

    // 3. Create a Design via API and read its design.json path
    const createDesignRes = await fetch(`${ctx.baseUrl}/api/v1/designs/create`, {
      method: "POST",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ title: "Landing Concept" }),
    });
    expect(createDesignRes.status).toBe(200);
    const createdDesign = (await createDesignRes.json()) as {
      id: string;
      absolutePath: string;
    };
    const designFileRes = await fetch(
      `${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(createdDesign.absolutePath)}`,
      { headers: authHeaders() },
    );
    expect(designFileRes.status).toBe(200);
    const designFileBody = (await designFileRes.json()) as Record<string, unknown>;
    expect(designFileBody["language"]).toBe("json");
    expect(designFileBody["resolvedTarget"]).toEqual({
      kind: "design",
      id: createdDesign.id,
    });
  });

  it("handles binary files, directories (400), missing files (404), and >2 MiB files (413)", async () => {
    const ctx = await setupDaemon();

    // Binary file (NUL byte within first 8 KiB)
    const binPath = path.join(ctx.workDir, "blob.bin");
    const binBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
    fs.writeFileSync(binPath, binBuf);
    const binStat = fs.statSync(binPath);
    const binRes = await fetch(`${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(binPath)}`, {
      headers: authHeaders(),
    });
    expect(binRes.status).toBe(200);
    expect(await binRes.json()).toEqual({
      path: path.resolve(binPath),
      name: "blob.bin",
      binary: true,
      sizeBytes: binStat.size,
      mtimeMs: Math.floor(binStat.mtimeMs),
      content: null,
      lineCount: 0,
      language: "binary",
      readonly: true,
    });

    // Directory rejection (400)
    const dirRes = await fetch(
      `${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(ctx.workDir)}`,
      { headers: authHeaders() },
    );
    expect(dirRes.status).toBe(400);
    expect(await dirRes.json()).toEqual({
      error: "Path is a directory",
      path: path.resolve(ctx.workDir),
      isDirectory: true,
    });

    // Missing file (404)
    const missingPath = path.join(ctx.workDir, "does-not-exist.txt");
    const missingRes = await fetch(
      `${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(missingPath)}`,
      { headers: authHeaders() },
    );
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toEqual({
      error: "File not found",
      path: path.resolve(missingPath),
    });

    // >2 MiB rejection (413)
    const bigPath = path.join(ctx.workDir, "big.txt");
    const bigSize = 2 * 1024 * 1024 + 1;
    fs.writeFileSync(bigPath, Buffer.alloc(bigSize, 0x61));
    const bigRes = await fetch(`${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(bigPath)}`, {
      headers: authHeaders(),
    });
    expect(bigRes.status).toBe(413);
    expect(await bigRes.json()).toEqual({
      error: "File too large to open in viewer (max 2 MiB)",
      path: path.resolve(bigPath),
      sizeBytes: bigSize,
    });
  });

  it("saves edits atomically via PUT, preserves permissions, rejects mtime conflicts (409), and returns updated content", async () => {
    const ctx = await setupDaemon();
    const filePath = path.join(ctx.workDir, "script.sh");
    const initial = "#!/bin/sh\necho one\n";
    fs.writeFileSync(filePath, initial, { encoding: "utf8", mode: 0o755 });
    fs.chmodSync(filePath, 0o755);

    // Read initial mtime
    const get1 = await fetch(`${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(filePath)}`, {
      headers: authHeaders(),
    });
    expect(get1.status).toBe(200);
    const body1 = (await get1.json()) as { mtimeMs: number; content: string; language: string };
    expect(body1.content).toBe(initial);
    expect(body1.language).toBe("shell");

    // Stale expectedMtimeMs -> 409 conflict
    const conflictRes = await fetch(`${ctx.baseUrl}/api/v1/files`, {
      method: "PUT",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        path: filePath,
        content: "#!/bin/sh\necho stale\n",
        expectedMtimeMs: body1.mtimeMs - 10_000,
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { error: string; currentMtimeMs: number };
    expect(conflictBody.error).toBe("File changed on disk since opened");
    expect(conflictBody.currentMtimeMs).toBe(body1.mtimeMs);
    // File untouched
    expect(fs.readFileSync(filePath, "utf8")).toBe(initial);

    // Valid PUT with matching expectedMtimeMs
    const updated = "#!/bin/sh\necho two\necho three\n";
    const putRes = await fetch(`${ctx.baseUrl}/api/v1/files`, {
      method: "PUT",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        path: filePath,
        content: updated,
        expectedMtimeMs: body1.mtimeMs,
      }),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as {
      ok: boolean;
      path: string;
      sizeBytes: number;
      lineCount: number;
      mtimeMs: number;
    };
    expect(putBody.ok).toBe(true);
    expect(putBody.path).toBe(path.resolve(filePath));
    expect(putBody.sizeBytes).toBe(Buffer.byteLength(updated, "utf8"));
    expect(putBody.lineCount).toBe(4);
    expect(typeof putBody.mtimeMs).toBe("number");

    // Executable mode preserved
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o755);

    // Subsequent GET returns updated content
    const get2 = await fetch(`${ctx.baseUrl}/api/v1/files?path=${encodeURIComponent(filePath)}`, {
      headers: authHeaders(),
    });
    expect(get2.status).toBe(200);
    const body2 = (await get2.json()) as { content: string; sizeBytes: number; mtimeMs: number };
    expect(body2.content).toBe(updated);
    expect(body2.sizeBytes).toBe(Buffer.byteLength(updated, "utf8"));
    expect(body2.mtimeMs).toBe(putBody.mtimeMs);

    // Rejects >2 MiB write content
    const tooBigContent = "x".repeat(2 * 1024 * 1024 + 1);
    const bigPut = await fetch(`${ctx.baseUrl}/api/v1/files`, {
      method: "PUT",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ path: filePath, content: tooBigContent }),
    });
    expect(bigPut.status).toBe(413);

    // Rejects invalid payloads
    const badPathPut = await fetch(`${ctx.baseUrl}/api/v1/files`, {
      method: "PUT",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ path: "rel.txt", content: "hi" }),
    });
    expect(badPathPut.status).toBe(400);

    const badContentPut = await fetch(`${ctx.baseUrl}/api/v1/files`, {
      method: "PUT",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ path: filePath, content: 123 }),
    });
    expect(badContentPut.status).toBe(400);

    const dirPut = await fetch(`${ctx.baseUrl}/api/v1/files`, {
      method: "PUT",
      headers: authHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ path: ctx.workDir, content: "nope" }),
    });
    expect(dirPut.status).toBe(400);
  });
});
