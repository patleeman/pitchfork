import type { ForkThreadInput } from "@pitchfork/runtime";

export function parseForkRequest(body: Record<string, unknown>): ForkThreadInput {
  const interactive = body["interactive"] === true;
  const title = typeof body["title"] === "string" ? body["title"].trim() : "";
  const goal = typeof body["goal"] === "string" ? body["goal"].trim() : title;
  const role =
    typeof body["role"] === "string" ? body["role"] : interactive ? "supervisor" : "worker";
  const prompt = typeof body["prompt"] === "string" ? body["prompt"].trim() : "";
  if (role !== "worker" && role !== "reviewer" && role !== "supervisor")
    throw new Error("Invalid thread role");
  const wikiPaths = Array.isArray(body["wikiPaths"])
    ? body["wikiPaths"].filter((p): p is string => typeof p === "string")
    : ["/root.md"];
  const cwd =
    typeof body["cwd"] === "string" && body["cwd"].trim() ? body["cwd"].trim() : undefined;
  const rawWs = typeof body["workspace"] === "string" ? body["workspace"] : undefined;
  const workspace =
    rawWs === "worktree" || rawWs === "private" || rawWs === "shared" ? rawWs : undefined;
  const host = typeof body["host"] === "string" ? body["host"] : undefined;
  const provider = typeof body["provider"] === "string" ? body["provider"] : undefined;
  const model = typeof body["model"] === "string" ? body["model"] : undefined;
  return {
    interactive,
    title,
    goal,
    role,
    prompt,
    wikiPaths,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}
