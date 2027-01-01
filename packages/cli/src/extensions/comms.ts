import type { ExtensionViewItem, ExtensionViewPayload, ThreadId } from "@pitchfork/core";
import { isThreadId } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

interface BoardPostRow {
  id: number;
  subtree_id: string;
  author_id: string;
  author_role: string;
  topic: string;
  body: string;
  mentions_json: string;
  created_at: string;
}

const MENTION_RE = /@(thr_[a-zA-Z0-9_-]+)/g;

function extractMentions(text: string): ThreadId[] {
  const seen = new Set<ThreadId>();
  for (const m of text.matchAll(MENTION_RE)) {
    const id = m[1];
    if (id && isThreadId(id)) seen.add(id);
  }
  return Array.from(seen);
}

/**
 * Built-in `comms` extension:
 * Shared subtree message board for multi-worker collaboration, with `@thr_...` mentions
 * waking mentioned peers via Pitchfork's core subtree peer messaging.
 */
export function createCommsExtension(): PitchforkExtension {
  return {
    id: "comms",
    name: "Worker Comms Board",
    version: "0.1.0",
    description:
      "Subtree-scoped shared message board with @thread mention wakeups for collaborating workers.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("comms");
      db.exec(`
        CREATE TABLE IF NOT EXISTS board_posts (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          subtree_id TEXT NOT NULL,
          author_id TEXT NOT NULL,
          author_role TEXT NOT NULL,
          topic TEXT NOT NULL DEFAULT 'general',
          body TEXT NOT NULL,
          mentions_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_board_posts_subtree ON board_posts(subtree_id, id DESC);
      `);

      const resolveSubtreeId = (ownerId: string, requested?: string): string => {
        if (ownerId !== "main" && isThreadId(ownerId)) {
          const t = api.runtime.store.ledger.getThread(ownerId);
          if (t) return t.rootAncestorId;
        }
        if (requested && isThreadId(requested)) {
          const t = api.runtime.store.ledger.getThread(requested);
          return t ? t.rootAncestorId : requested;
        }
        return "main";
      };

      api.registerTool(
        {
          name: "board_post",
          description:
            "Post a note, contract, or handoff to your subtree's shared worker board. Mentioning `@thr_...` automatically wakes that peer thread.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            required: ["body"],
            properties: {
              topic: { type: "string", description: "Short topic label (default 'general')." },
              body: { type: "string" },
              subtree_id: {
                type: "string",
                description: "Optional subtree root thread ID (when posting from main).",
              },
            },
          },
        },
        async (claims, args) => {
          const body = String(args["body"] ?? "").trim();
          if (!body) throw new Error("body is required");
          const topic = String(args["topic"] ?? "general").trim() || "general";
          const subtreeId = resolveSubtreeId(
            claims.ownerId,
            typeof args["subtree_id"] === "string" ? args["subtree_id"] : undefined,
          );
          const mentions = extractMentions(body);
          const now = new Date().toISOString();
          const info = db
            .prepare(
              `INSERT INTO board_posts (subtree_id, author_id, author_role, topic, body, mentions_json, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              subtreeId,
              claims.ownerId,
              claims.role,
              topic,
              body,
              JSON.stringify(mentions),
              now,
            );
          const postId = Number(info.lastInsertRowid);

          const notified: string[] = [];
          const skipped: { threadId: string; error: string }[] = [];
          for (const targetId of mentions) {
            if (targetId === claims.ownerId) continue;
            try {
              await api.runtime.sendPeerMessage(claims, {
                targetThreadId: targetId,
                message: `[Board #${postId} · ${topic}]\n${body}`,
                mode: "queue",
              });
              notified.push(targetId);
            } catch (err) {
              skipped.push({
                threadId: targetId,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }

          api.emitUpdate("main");
          return {
            postId,
            subtreeId,
            topic,
            mentions,
            notified,
            ...(skipped.length > 0 ? { skipped } : {}),
          };
        },
      );

      api.registerTool(
        {
          name: "board_read",
          description: "Read shared posts from your subtree's worker communication board.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            properties: {
              topic: { type: "string" },
              subtree_id: { type: "string" },
              after_id: { type: "integer" },
              limit: { type: "integer" },
            },
          },
        },
        (claims, args) => {
          const subtreeId = resolveSubtreeId(
            claims.ownerId,
            typeof args["subtree_id"] === "string" ? args["subtree_id"] : undefined,
          );
          const topic =
            typeof args["topic"] === "string" && args["topic"].trim()
              ? args["topic"].trim()
              : undefined;
          const afterId =
            typeof args["after_id"] === "number" ? Math.max(0, Math.floor(args["after_id"])) : 0;
          const limit =
            typeof args["limit"] === "number"
              ? Math.max(1, Math.min(100, Math.floor(args["limit"])))
              : 30;

          const rows = (topic
            ? db
                .prepare(
                  `SELECT * FROM board_posts WHERE subtree_id = ? AND topic = ? AND id > ?
                     ORDER BY id ASC LIMIT ?`,
                )
                .all(subtreeId, topic, afterId, limit)
            : db
                .prepare(
                  `SELECT * FROM board_posts WHERE subtree_id = ? AND id > ?
                     ORDER BY id ASC LIMIT ?`,
                )
                .all(subtreeId, afterId, limit)) as unknown as BoardPostRow[];

          return {
            subtreeId,
            posts: rows.map((r) => ({
              id: r.id,
              authorId: r.author_id,
              authorRole: r.author_role,
              topic: r.topic,
              body: r.body,
              mentions: JSON.parse(r.mentions_json) as string[],
              createdAt: r.created_at,
            })),
          };
        },
      );

      api.registerView(
        {
          id: "main",
          title: "Comms Board",
          description: "Shared subtree worker message board",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const rows = db
            .prepare("SELECT * FROM board_posts ORDER BY id DESC LIMIT 60")
            .all() as unknown as BoardPostRow[];
          const items: ExtensionViewItem[] = rows.map((r) => ({
            id: String(r.id),
            label: `#${r.id} [${r.topic}] ${r.author_id}`,
            badge: r.subtree_id,
            description: r.body.replace(/\s+/g, " ").slice(0, 80),
            detailMarkdown: [
              `## Post #${r.id} · ${r.topic}`,
              `- Subtree: \`${r.subtree_id}\``,
              `- Author: \`${r.author_id}\` (${r.author_role})`,
              `- At: ${r.created_at}`,
              "",
              r.body,
            ].join("\n"),
          }));
          return {
            kind: "list_detail",
            title: "Worker Comms Board",
            summary: `${rows.length} recent post(s)`,
            emptyMessage:
              "No worker board posts yet. Workers can collaborate via board_post and thread_send.",
            items,
          };
        },
      );

      api.registerCommand(
        {
          name: "comms",
          description: "Inspect or post to the worker communication board",
          usage: "fk comms [list [subtree_id] | post <subtree_id> <topic> <body>]",
        },
        (args) => {
          const sub = args[0] ?? "list";
          if (sub === "post" && args.length >= 4) {
            const subtreeId = args[1]!;
            const topic = args[2]!;
            const body = args.slice(3).join(" ");
            const now = new Date().toISOString();
            const info = db
              .prepare(
                `INSERT INTO board_posts (subtree_id, author_id, author_role, topic, body, mentions_json, created_at)
                 VALUES (?, 'main', 'supervisor', ?, ?, ?, ?)`,
              )
              .run(subtreeId, topic, body, JSON.stringify(extractMentions(body)), now);
            api.emitUpdate("main");
            return {
              ok: true,
              output: `Posted #${Number(info.lastInsertRowid)} to ${subtreeId} [${topic}].`,
            };
          }
          const filter = sub === "list" ? args[1] : undefined;
          const rows = (filter
            ? db
                .prepare("SELECT * FROM board_posts WHERE subtree_id = ? ORDER BY id DESC LIMIT 30")
                .all(filter)
            : db
                .prepare("SELECT * FROM board_posts ORDER BY id DESC LIMIT 30")
                .all()) as unknown as BoardPostRow[];
          if (rows.length === 0) return { ok: true, output: "No worker board posts yet." };
          return {
            ok: true,
            output: rows
              .map((r) => `#${r.id} [${r.subtree_id}/${r.topic}] ${r.author_id}: ${r.body}`)
              .join("\n"),
          };
        },
      );
    },
  };
}
