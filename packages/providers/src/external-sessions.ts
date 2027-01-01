import fs from "node:fs";
import type { ExternalSessionResolver, ThreadEvent } from "@pitchfork/core";

/**
 * Reads external JSONL session transcripts started outside Pitchfork (`external:jsonl:<abs-path>`,
 * `external:pi:<abs-path>`, `external:codex:<abs-path>`), normalizing turns into `ThreadEvent`s.
 */
export class NativeExternalSessionResolver implements ExternalSessionResolver {
  canResolve(uri: string): boolean {
    return (
      uri.startsWith("external:jsonl:") ||
      uri.startsWith("external:pi:") ||
      uri.startsWith("external:codex:")
    );
  }

  async readEvents(
    uri: string,
    options?: { readonly fromSeq?: number; readonly limit?: number },
  ): Promise<readonly ThreadEvent[]> {
    const filePath = uri.slice(uri.indexOf(":", "external:".length) + 1);
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error(`External session file not found: ${uri}`);
    }

    const rawLines = fs
      .readFileSync(filePath, "utf8")
      .split("\n")
      .filter((l) => l.trim().startsWith("{"));

    const normalized: ThreadEvent[] = [];
    let seq = 0;

    for (const line of rawLines) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const ts =
        typeof obj["timestamp"] === "string"
          ? obj["timestamp"]
          : typeof obj["ts"] === "string"
            ? obj["ts"]
            : new Date(0).toISOString();

      // Support Pi (`{ type: "message", message: { role, content } }`) and generic `{ role, text/content }`.
      const msg =
        obj["type"] === "message" && obj["message"] && typeof obj["message"] === "object"
          ? (obj["message"] as Record<string, unknown>)
          : obj;

      const role = typeof msg["role"] === "string" ? msg["role"] : "";
      if (role === "user" || role === "human" || role === "assistant") {
        const text = extractMessageText(msg["content"] ?? msg["text"]);
        if (text.length > 0) {
          seq++;
          normalized.push({
            seq,
            ts,
            kind: "message",
            actor: role === "assistant" ? "assistant" : "human",
            text,
          });
        }
      }
    }

    const fromSeq = Math.max(1, options?.fromSeq ?? 1);
    const limit = Math.max(1, options?.limit ?? 100);
    return normalized.slice(fromSeq - 1, fromSeq - 1 + limit);
  }
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    const chunks: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object") {
        const rec = block as Record<string, unknown>;
        if (rec["type"] === "text" && typeof rec["text"] === "string") {
          chunks.push(rec["text"]);
        }
      }
    }
    return chunks.join("");
  }
  return "";
}
