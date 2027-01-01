import type { IncomingMessage, ServerResponse } from "node:http";
import { syncArchiveToHost } from "../host-sync.js";
import type { RouteContext } from "./context.js";
import { decodeStrictBase64, HttpApiError, readJsonBody, sendJson } from "./context.js";

const MAX_SYNC_ARCHIVE_BYTES = 24 * 1024 * 1024;
const MAX_SYNC_JSON_BODY_BYTES = 32 * 1024 * 1024;

export async function handleHostsRoutes(
  ctx: RouteContext,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (method === "GET" && pathname === "/api/v1/hosts") {
    sendJson(res, 200, ctx.buildHostsPayload());
    return true;
  }

  const hostExecMatch = /^\/api\/v1\/hosts\/([^/]+)\/exec$/.exec(pathname);
  if (method === "POST" && hostExecMatch) {
    const hostName = decodeURIComponent(hostExecMatch[1]!);
    const body = await readJsonBody(req);
    const command = typeof body["command"] === "string" ? body["command"] : "";
    const cwd = typeof body["cwd"] === "string" ? body["cwd"] : undefined;
    const rawTimeout =
      typeof body["timeoutMs"] === "number"
        ? body["timeoutMs"]
        : typeof body["timeout_ms"] === "number"
          ? body["timeout_ms"]
          : undefined;
    const result = await ctx.execOnHost(hostName, {
      command,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(rawTimeout !== undefined ? { timeoutMs: rawTimeout } : {}),
    });
    sendJson(res, 200, result);
    return true;
  }

  const hostSyncMatch = /^\/api\/v1\/hosts\/([^/]+)\/sync$/.exec(pathname);
  if (method === "POST" && hostSyncMatch) {
    const hostName = decodeURIComponent(hostSyncMatch[1]!);
    if (!ctx.hasShellHost(hostName.trim())) {
      throw new HttpApiError(
        404,
        `Remote host '${hostName.trim()}' is not connected or does not support shell execution.`,
        "NOT_FOUND",
      );
    }
    const body = await readJsonBody(req, MAX_SYNC_JSON_BODY_BYTES);
    const remoteDir =
      typeof body["remoteDir"] === "string"
        ? body["remoteDir"]
        : typeof body["remote_dir"] === "string"
          ? body["remote_dir"]
          : "";
    if (!remoteDir.trim()) {
      throw new HttpApiError(400, "remoteDir is required");
    }
    const rawTimeout =
      typeof body["timeoutMs"] === "number"
        ? body["timeoutMs"]
        : typeof body["timeout_ms"] === "number"
          ? body["timeout_ms"]
          : undefined;
    const chunkBytes =
      typeof body["chunkBytes"] === "number"
        ? body["chunkBytes"]
        : typeof body["chunk_bytes"] === "number"
          ? body["chunk_bytes"]
          : undefined;
    const concurrency = typeof body["concurrency"] === "number" ? body["concurrency"] : undefined;
    const archiveBase64 =
      typeof body["archiveBase64"] === "string"
        ? body["archiveBase64"]
        : typeof body["archive_base64"] === "string"
          ? body["archive_base64"]
          : undefined;
    if (archiveBase64 !== undefined) {
      const { buffer: archiveBuffer } = decodeStrictBase64(archiveBase64, {
        maxDecodedBytes: MAX_SYNC_ARCHIVE_BYTES,
        fieldName: "archiveBase64",
        rejectEmpty: true,
      });
      const expectedSha256 =
        typeof body["expectedSha256"] === "string"
          ? body["expectedSha256"]
          : typeof body["expected_sha256"] === "string"
            ? body["expected_sha256"]
            : undefined;
      const result = await syncArchiveToHost(ctx.execOnHost, hostName, {
        archiveBuffer,
        remoteDir,
        ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
        ...(rawTimeout !== undefined ? { timeoutMs: rawTimeout } : {}),
        ...(chunkBytes !== undefined ? { chunkBytes } : {}),
        ...(concurrency !== undefined ? { concurrency } : {}),
      });
      sendJson(res, 200, result);
      return true;
    }
    const localDir =
      typeof body["localDir"] === "string"
        ? body["localDir"]
        : typeof body["local_dir"] === "string"
          ? body["local_dir"]
          : "";
    if (!localDir.trim()) {
      throw new HttpApiError(400, "localDir or archiveBase64 is required");
    }
    const excludes = Array.isArray(body["excludes"])
      ? body["excludes"].filter((v): v is string => typeof v === "string")
      : undefined;
    const result = await ctx.syncOnHost(hostName, {
      localDir,
      remoteDir,
      ...(excludes !== undefined ? { excludes } : {}),
      ...(rawTimeout !== undefined ? { timeoutMs: rawTimeout } : {}),
      ...(chunkBytes !== undefined ? { chunkBytes } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
    });
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
