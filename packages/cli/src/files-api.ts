import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { isDesignId } from "@pitchfork/core";

export const MAX_HOST_FILE_BYTES = 2 * 1024 * 1024;
export const BINARY_SNIFF_BYTES = 8 * 1024;

export type HostFileResolvedTarget =
  | { readonly kind: "page"; readonly id: string; readonly title: string }
  | { readonly kind: "wiki"; readonly path: string }
  | { readonly kind: "design"; readonly id: string };

export interface HostFileResolverDeps {
  readonly dataDir: string;
  readonly lookupPageByPath?: (input: {
    readonly relPath: string;
    readonly absolutePath: string;
  }) => Promise<{ readonly id: string; readonly title: string } | null>;
  readonly lookupDesignBySlugOrId?: (slugOrId: string) => Promise<{ readonly id: string } | null>;
}

export interface HostFileApiResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

const EXTENSION_LANGUAGE_MAP: Readonly<Record<string, string>> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "jsx",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".jsonc": "jsonc",
  ".md": "markdown",
  ".mdx": "mdx",
  ".rs": "rust",
  ".py": "python",
  ".swift": "swift",
  ".sh": "shell",
  ".bash": "bash",
  ".zsh": "zsh",
  ".css": "css",
  ".html": "html",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".sql": "sql",
  ".c": "c",
  ".cpp": "cpp",
  ".h": "c",
  ".hpp": "cpp",
  ".hip": "cpp",
  ".cu": "cuda",
  ".go": "go",
  ".txt": "text",
};

export function languageForFilePath(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return EXTENSION_LANGUAGE_MAP[ext] ?? "text";
}

export function countLines(content: string): number {
  if (content.length === 0) return 0;
  return content.split(/\r?\n/).length;
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const end = Math.min(buf.byteLength, BINARY_SNIFF_BYTES);
  return buf.subarray(0, end).includes(0);
}

export function validateHostFilePath(
  rawPath: unknown,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly error: string } {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    return { ok: false, error: "path query parameter must be a non-empty absolute path" };
  }
  if (rawPath.includes("\0")) {
    return { ok: false, error: "Invalid path: contains NUL byte" };
  }
  if (!path.isAbsolute(rawPath)) {
    return { ok: false, error: "path must be an absolute path" };
  }
  return { ok: true, path: path.resolve(rawPath) };
}

function isGitInternalPath(relPosix: string): boolean {
  const parts = relPosix.split("/");
  return parts.some((part) => part.toLowerCase() === ".git");
}

function relativeInsideDir(parentDir: string, targetPath: string): string | null {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  const direct = path.relative(resolvedParent, resolvedTarget);
  if (direct.length > 0 && !direct.startsWith("..") && !path.isAbsolute(direct)) {
    return direct.split(path.sep).join("/");
  }
  try {
    const realParent = fs.realpathSync(resolvedParent);
    const realTarget = fs.realpathSync(resolvedTarget);
    const realRel = path.relative(realParent, realTarget);
    if (realRel.length > 0 && !realRel.startsWith("..") && !path.isAbsolute(realRel)) {
      return realRel.split(path.sep).join("/");
    }
  } catch {
    // Ignore when either path does not exist or cannot be realpath'd.
  }
  return null;
}

function errorCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isReadonly(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.W_OK);
    return false;
  } catch {
    return true;
  }
}

export async function resolvePitchforkTarget(
  resolvedPath: string,
  deps: HostFileResolverDeps,
): Promise<{ readonly target?: HostFileResolvedTarget; readonly mayHaveChangedDisk: boolean }> {
  const pagesDir = path.resolve(deps.dataDir, "pages");
  const pagesRel = relativeInsideDir(pagesDir, resolvedPath);
  if (pagesRel !== null) {
    if (!isGitInternalPath(pagesRel) && pagesRel.endsWith(".md") && deps.lookupPageByPath) {
      try {
        const page = await deps.lookupPageByPath({
          relPath: pagesRel,
          absolutePath: resolvedPath,
        });
        if (page) {
          return {
            target: { kind: "page", id: page.id, title: page.title },
            mayHaveChangedDisk: true,
          };
        }
      } catch {
        // Not a valid or indexed Page record.
      }
      return { mayHaveChangedDisk: true };
    }
    return { mayHaveChangedDisk: false };
  }

  const wikiDir = path.resolve(deps.dataDir, "wiki");
  const wikiRel = relativeInsideDir(wikiDir, resolvedPath);
  if (wikiRel !== null) {
    if (!isGitInternalPath(wikiRel)) {
      return {
        target: { kind: "wiki", path: `/${wikiRel}` },
        mayHaveChangedDisk: false,
      };
    }
    return { mayHaveChangedDisk: false };
  }

  const designsDir = path.resolve(deps.dataDir, "designs");
  const designsRel = relativeInsideDir(designsDir, resolvedPath);
  if (designsRel !== null) {
    if (!isGitInternalPath(designsRel)) {
      const firstSegment = designsRel.split("/")[0];
      if (firstSegment) {
        if (deps.lookupDesignBySlugOrId) {
          try {
            const design = await deps.lookupDesignBySlugOrId(firstSegment);
            if (design) {
              return {
                target: { kind: "design", id: design.id },
                mayHaveChangedDisk: false,
              };
            }
          } catch {
            // Fall through to filesystem check.
          }
        }
        const metaPath = path.join(designsDir, firstSegment, "design.json");
        if (fs.existsSync(metaPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { id?: unknown };
            if (typeof parsed.id === "string" && isDesignId(parsed.id)) {
              return {
                target: { kind: "design", id: parsed.id },
                mayHaveChangedDisk: false,
              };
            }
          } catch {
            // Ignore malformed design.json.
          }
        }
        if (isDesignId(firstSegment)) {
          return {
            target: { kind: "design", id: firstSegment },
            mayHaveChangedDisk: false,
          };
        }
      }
    }
    return { mayHaveChangedDisk: false };
  }

  return { mayHaveChangedDisk: false };
}

export async function readHostFile(
  rawPath: unknown,
  deps: HostFileResolverDeps,
): Promise<HostFileApiResponse> {
  const validated = validateHostFilePath(rawPath);
  if (!validated.ok) {
    return { status: 400, body: { error: validated.error } };
  }
  const resolvedPath = validated.path;

  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: 404, body: { error: "File not found", path: resolvedPath } };
    }
    if (code === "EACCES" || code === "EPERM") {
      return { status: 403, body: { error: "Permission denied", path: resolvedPath } };
    }
    return {
      status: 400,
      body: { error: err instanceof Error ? err.message : String(err), path: resolvedPath },
    };
  }

  if (stat.isDirectory()) {
    return {
      status: 400,
      body: { error: "Path is a directory", path: resolvedPath, isDirectory: true },
    };
  }
  if (!stat.isFile()) {
    return {
      status: 400,
      body: { error: "Path is not a regular file", path: resolvedPath },
    };
  }
  if (stat.size > MAX_HOST_FILE_BYTES) {
    return {
      status: 413,
      body: {
        error: "File too large to open in viewer (max 2 MiB)",
        path: resolvedPath,
        sizeBytes: stat.size,
      },
    };
  }

  const { target: resolvedTarget, mayHaveChangedDisk } = await resolvePitchforkTarget(
    resolvedPath,
    deps,
  );
  if (mayHaveChangedDisk) {
    try {
      stat = fs.statSync(resolvedPath);
    } catch {
      return { status: 404, body: { error: "File not found", path: resolvedPath } };
    }
    if (stat.size > MAX_HOST_FILE_BYTES) {
      return {
        status: 413,
        body: {
          error: "File too large to open in viewer (max 2 MiB)",
          path: resolvedPath,
          sizeBytes: stat.size,
        },
      };
    }
  }

  let buf: Buffer;
  try {
    buf = fs.readFileSync(resolvedPath);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: 404, body: { error: "File not found", path: resolvedPath } };
    }
    if (code === "EACCES" || code === "EPERM") {
      return { status: 403, body: { error: "Permission denied", path: resolvedPath } };
    }
    return {
      status: 500,
      body: { error: err instanceof Error ? err.message : String(err), path: resolvedPath },
    };
  }

  if (buf.byteLength > MAX_HOST_FILE_BYTES) {
    return {
      status: 413,
      body: {
        error: "File too large to open in viewer (max 2 MiB)",
        path: resolvedPath,
        sizeBytes: buf.byteLength,
      },
    };
  }

  const name = path.basename(resolvedPath);
  const mtimeMs = Math.floor(stat.mtimeMs);
  if (isBinaryBuffer(buf)) {
    return {
      status: 200,
      body: {
        path: resolvedPath,
        name,
        language: "binary",
        content: null,
        lineCount: 0,
        sizeBytes: stat.size,
        mtimeMs,
        binary: true,
        readonly: true,
        ...(resolvedTarget ? { resolvedTarget } : {}),
      },
    };
  }

  const content = buf.toString("utf8");
  return {
    status: 200,
    body: {
      path: resolvedPath,
      name,
      language: languageForFilePath(resolvedPath),
      content,
      lineCount: countLines(content),
      sizeBytes: stat.size,
      mtimeMs,
      binary: false,
      readonly: isReadonly(resolvedPath),
      ...(resolvedTarget ? { resolvedTarget } : {}),
    },
  };
}

export function writeHostFile(body: Record<string, unknown>): HostFileApiResponse {
  const validated = validateHostFilePath(body["path"]);
  if (!validated.ok) {
    return { status: 400, body: { error: validated.error } };
  }
  const resolvedPath = validated.path;

  const content = body["content"];
  if (typeof content !== "string") {
    return { status: 400, body: { error: "content must be a string" } };
  }

  const byteLength = Buffer.byteLength(content, "utf8");
  if (byteLength > MAX_HOST_FILE_BYTES) {
    return {
      status: 413,
      body: {
        error: "File too large to write (max 2 MiB)",
        path: resolvedPath,
        sizeBytes: byteLength,
      },
    };
  }

  const expectedMtimeMsRaw = body["expectedMtimeMs"];
  if (
    expectedMtimeMsRaw !== undefined &&
    (typeof expectedMtimeMsRaw !== "number" || !Number.isFinite(expectedMtimeMsRaw))
  ) {
    return { status: 400, body: { error: "expectedMtimeMs must be a finite number" } };
  }
  const expectedMtimeMs = expectedMtimeMsRaw;

  let existingStat: fs.Stats | null = null;
  try {
    existingStat = fs.statSync(resolvedPath);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT" || code === "ENOTDIR") {
      existingStat = null;
    } else if (code === "EACCES" || code === "EPERM") {
      return { status: 403, body: { error: "Permission denied", path: resolvedPath } };
    } else {
      return {
        status: 400,
        body: { error: err instanceof Error ? err.message : String(err), path: resolvedPath },
      };
    }
  }

  if (existingStat) {
    if (existingStat.isDirectory()) {
      return {
        status: 400,
        body: { error: "Path is a directory", path: resolvedPath, isDirectory: true },
      };
    }
    if (!existingStat.isFile()) {
      return {
        status: 400,
        body: { error: "Path is not a regular file", path: resolvedPath },
      };
    }
    if (expectedMtimeMs !== undefined) {
      const currentMtimeMs = Math.floor(existingStat.mtimeMs);
      if (Math.abs(currentMtimeMs - expectedMtimeMs) > 1) {
        return {
          status: 409,
          body: { error: "File changed on disk since opened", currentMtimeMs },
        };
      }
    }
  } else {
    if (expectedMtimeMs !== undefined) {
      return {
        status: 409,
        body: { error: "File changed on disk since opened", currentMtimeMs: null },
      };
    }
    const parentDir = path.dirname(resolvedPath);
    if (!fs.existsSync(parentDir)) {
      return { status: 404, body: { error: "Parent directory not found", path: resolvedPath } };
    }
  }

  const mode = existingStat ? existingStat.mode & 0o7777 : undefined;
  const dir = path.dirname(resolvedPath);
  const tempPath = path.join(dir, `.pitchfork-tmp-${process.pid}-${randomUUID()}`);

  try {
    const fd = fs.openSync(tempPath, "wx", mode ?? 0o666);
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (mode !== undefined) {
      fs.chmodSync(tempPath, mode);
    }
    fs.renameSync(tempPath, resolvedPath);
  } catch (err) {
    const code = errorCode(err);
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
      return { status: 403, body: { error: "Permission denied", path: resolvedPath } };
    }
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: 404, body: { error: "Parent directory not found", path: resolvedPath } };
    }
    return {
      status: 500,
      body: { error: err instanceof Error ? err.message : String(err), path: resolvedPath },
    };
  } finally {
    fs.rmSync(tempPath, { force: true });
  }

  const writtenStat = fs.statSync(resolvedPath);
  return {
    status: 200,
    body: {
      ok: true,
      path: resolvedPath,
      sizeBytes: writtenStat.size,
      lineCount: countLines(content),
      mtimeMs: Math.floor(writtenStat.mtimeMs),
    },
  };
}
