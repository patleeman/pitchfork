import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProviderCatalogService } from "../extensions/providers.js";
import { readJsonBody, sendJson } from "./context.js";

const PROVIDER_ID_PATH_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/i;

export interface ProviderRoutesContext {
  readonly catalog: ProviderCatalogService;
}

/**
 * Handles provider catalog, ACP registry, version/update check, and safe
 * non-shell install/update routes under `/api/v1/providers/*`.
 */
export async function handleProviderRoutes(
  ctx: ProviderRoutesContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (
    method === "GET" &&
    (pathname === "/api/v1/providers/catalog" || pathname === "/api/v1/providers/registry")
  ) {
    const q = url.searchParams.get("q") ?? undefined;
    const kind = url.searchParams.get("kind") ?? undefined;
    const installedOnly = url.searchParams.get("installed") === "1";
    const refresh = url.searchParams.get("refresh") === "1";
    const snapshot = await ctx.catalog.getCatalog({
      ...(q !== undefined ? { q } : {}),
      ...(kind !== undefined ? { kind } : {}),
      installedOnly,
      refresh,
      probeVersions: true,
    });
    sendJson(res, 200, snapshot);
    return true;
  }

  if (method === "GET" && pathname === "/api/v1/providers/updates") {
    const refresh = url.searchParams.get("refresh") === "1";
    const wait = url.searchParams.get("wait") === "1";
    const snapshot = await ctx.catalog.getUpdates({ refresh, wait });
    sendJson(res, 200, snapshot);
    return true;
  }

  const actionMatch = /^\/api\/v1\/providers\/([^/]+)\/(install|update)$/.exec(pathname);
  if (method === "POST" && actionMatch) {
    let providerId: string;
    try {
      providerId = decodeURIComponent(actionMatch[1]!);
    } catch {
      sendJson(res, 400, { error: "Invalid provider id encoding" });
      return true;
    }
    if (!PROVIDER_ID_PATH_RE.test(providerId)) {
      sendJson(res, 400, { error: `Invalid provider id '${providerId}'` });
      return true;
    }
    const action = actionMatch[2] as "install" | "update";
    const body = await readJsonBody(req);
    if (
      Object.hasOwn(body, "dryRun") &&
      body["dryRun"] !== undefined &&
      typeof body["dryRun"] !== "boolean"
    ) {
      sendJson(res, 400, { error: "dryRun must be a boolean" });
      return true;
    }
    const dryRun = body["dryRun"] === true;
    const result = await ctx.catalog.installOrUpdate(providerId, action, { dryRun });
    const status = result.ok
      ? 200
      : result.inProgress
        ? 409
        : result.manualRequired
          ? 422
          : result.message.startsWith("Unknown provider")
            ? 404
            : 500;
    sendJson(res, status, result);
    return true;
  }

  return false;
}
