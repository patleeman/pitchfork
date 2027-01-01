import crypto from "node:crypto";
import type {
  ExtensionViewItem,
  ExtensionViewPayload,
  LedgerEntry,
  OwnerId,
  ThreadId,
} from "@pitchfork/core";
import { isThreadId } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

interface ScheduledRow {
  id: string;
  target_owner: string;
  text: string;
  send_at: string;
  internal: number;
  cancel_on_human_reply: number;
  anchor_human_seq: number | null;
  status: "pending" | "dispatching" | "sent" | "failed" | "cancelled";
  error: string | null;
  created_at: string;
  sent_at: string | null;
}

function isMainHumanMessage(entry: LedgerEntry): boolean {
  return entry.kind === "message" && entry.role === "human" && entry.actor === "human";
}

interface DraftRow {
  id: string;
  target_owner: string;
  title: string;
  text: string;
  updated_at: string;
}

function parseSendAt(raw: string): string {
  const trimmed = raw.trim();
  const rel = trimmed.match(/^\+(\d+)\s*(s|sec|m|min|h|hr|d)$/i);
  if (rel?.[1] && rel[2]) {
    const qty = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit.startsWith("s")
      ? 1000
      : unit.startsWith("m")
        ? 60_000
        : unit.startsWith("h")
          ? 3_600_000
          : 86_400_000;
    return new Date(Date.now() + qty * mult).toISOString();
  }
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) {
    throw new Error(
      `Invalid send_at '${raw}' (use ISO timestamp or relative offset like +15m, +2h)`,
    );
  }
  return new Date(ts).toISOString();
}

/**
 * Built-in `scheduled-send` extension:
 * Schedule prompts to send later on `main` or any active thread, plus cross-client saved drafts.
 */
export function createScheduledSendExtension(): PitchforkExtension {
  return {
    id: "scheduled-send",
    name: "Scheduled Send & Drafts",
    version: "0.1.0",
    description:
      "Schedule delayed messages on Main, Branches, or Workers and store reusable drafts.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("scheduled-send");
      db.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_messages (
          id TEXT PRIMARY KEY,
          target_owner TEXT NOT NULL DEFAULT 'main',
          text TEXT NOT NULL,
          send_at TEXT NOT NULL,
          internal INTEGER NOT NULL DEFAULT 0,
          cancel_on_human_reply INTEGER NOT NULL DEFAULT 0,
          anchor_human_seq INTEGER,
          status TEXT NOT NULL DEFAULT 'pending',
          error TEXT,
          created_at TEXT NOT NULL,
          sent_at TEXT
        );

        CREATE TABLE IF NOT EXISTS saved_drafts (
          id TEXT PRIMARY KEY,
          target_owner TEXT NOT NULL DEFAULT 'main',
          title TEXT NOT NULL,
          text TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      db.exec("BEGIN IMMEDIATE");
      try {
        const cols = db.prepare("PRAGMA table_info(scheduled_messages)").all() as unknown as {
          readonly name: string;
        }[];
        if (!cols.some((c) => c.name === "internal")) {
          db.exec("ALTER TABLE scheduled_messages ADD COLUMN internal INTEGER NOT NULL DEFAULT 0");
        }
        if (!cols.some((c) => c.name === "cancel_on_human_reply")) {
          db.exec(
            "ALTER TABLE scheduled_messages ADD COLUMN cancel_on_human_reply INTEGER NOT NULL DEFAULT 0",
          );
        }
        if (!cols.some((c) => c.name === "anchor_human_seq")) {
          db.exec("ALTER TABLE scheduled_messages ADD COLUMN anchor_human_seq INTEGER");
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
      // Recover any rows orphaned mid-dispatch across a daemon restart or shutdown.
      db.prepare(
        "UPDATE scheduled_messages SET status = 'pending' WHERE status = 'dispatching'",
      ).run();

      const getLatestMainHumanSeq = (): number => {
        const ledger = api.runtime.store.ledger;
        let beforeSeq: number | undefined;
        const batchSize = 100;
        while (true) {
          const batch = ledger.readRange({
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
            kinds: ["message"],
            limit: batchSize,
          });
          if (batch.length === 0) return 0;
          for (let i = batch.length - 1; i >= 0; i--) {
            const entry = batch[i]!;
            if (isMainHumanMessage(entry)) return entry.seq;
          }
          if (batch.length < batchSize) return 0;
          beforeSeq = batch[0]!.seq;
        }
      };

      const hasMainHumanMessageAfter = (anchorSeq: number): boolean => {
        const ledger = api.runtime.store.ledger;
        let afterSeq = anchorSeq;
        const batchSize = 100;
        while (true) {
          const batch = ledger.readRange({
            afterSeq,
            kinds: ["message"],
            limit: batchSize,
          });
          if (batch.length === 0) return false;
          for (const entry of batch) {
            if (isMainHumanMessage(entry)) return true;
          }
          if (batch.length < batchSize) return false;
          afterSeq = batch[batch.length - 1]!.seq;
        }
      };

      const anchorEpochs = new Map<string, number>();

      const shouldCancelForHumanReply = (row: ScheduledRow): boolean => {
        if (row.cancel_on_human_reply !== 1) return false;
        // Fail-closed if an armed row somehow lost its anchor sequence.
        if (row.anchor_human_seq === null || !Number.isFinite(row.anchor_human_seq)) return true;
        const anchorEpoch = anchorEpochs.get(row.id);
        if (anchorEpoch !== undefined && api.runtime.getMainHumanInputEpoch() > anchorEpoch) {
          return true;
        }
        return hasMainHumanMessageAfter(row.anchor_human_seq);
      };

      let timer: ReturnType<typeof setInterval> | null = null;
      let unsubscribeLedger: (() => void) | null = null;
      let unsubscribeHumanQueued: (() => void) | null = null;
      let flushing = false;
      let stopping = false;
      const inFlight = new Set<Promise<void>>();

      const cancelPendingAfterHumanSeq = (humanSeq: number): void => {
        if (stopping || !db.isOpen) return;
        const rows = db
          .prepare(
            `SELECT id FROM scheduled_messages
             WHERE status = 'pending'
               AND cancel_on_human_reply = 1
               AND (anchor_human_seq IS NULL OR anchor_human_seq < ?)`,
          )
          .all(humanSeq) as unknown as { readonly id: string }[];
        if (rows.length === 0) return;
        const res = db
          .prepare(
            `UPDATE scheduled_messages
             SET status = 'cancelled', error = NULL
             WHERE status = 'pending'
               AND cancel_on_human_reply = 1
               AND (anchor_human_seq IS NULL OR anchor_human_seq < ?)`,
          )
          .run(humanSeq);
        for (const r of rows) anchorEpochs.delete(r.id);
        if (Number(res.changes ?? 0) > 0 && !stopping) {
          api.emitUpdate("main");
        }
      };

      const cancelPendingBeforeHumanEpoch = (humanEpoch: number): void => {
        if (stopping || !db.isOpen || anchorEpochs.size === 0) return;
        const toCancel: string[] = [];
        for (const [id, anchorEpoch] of anchorEpochs) {
          if (anchorEpoch < humanEpoch) toCancel.push(id);
        }
        if (toCancel.length === 0) return;
        let changed = 0;
        const stmt = db.prepare(
          "UPDATE scheduled_messages SET status = 'cancelled', error = NULL WHERE id = ? AND status = 'pending'",
        );
        for (const id of toCancel) {
          const res = stmt.run(id);
          if (Number(res.changes ?? 0) > 0) {
            changed++;
            anchorEpochs.delete(id);
          }
        }
        if (changed > 0 && !stopping) {
          api.emitUpdate("main");
        }
      };

      const trackInFlight = <T>(promise: Promise<T>): Promise<T> => {
        const settled = promise.then(
          () => {},
          () => {},
        );
        inFlight.add(settled);
        void settled.finally(() => {
          inFlight.delete(settled);
        });
        return promise;
      };

      const dispatchTarget = async (
        owner: string,
        text: string,
        internal = false,
        options?: {
          readonly actor?: string;
          readonly shouldExecute?: () => boolean;
        },
      ): Promise<void> => {
        if (owner === "main") {
          if (internal) {
            if (options?.shouldExecute) {
              await api.runtime.wakeMainInternal(text, { shouldExecute: options.shouldExecute });
            } else {
              await api.runtime.wakeMainInternal(text);
            }
          } else {
            if (options?.actor !== undefined) {
              await api.runtime.sendMainMessage(text, { actor: options.actor });
            } else {
              await api.runtime.sendMainMessage(text);
            }
          }
        } else if (isThreadId(owner)) {
          if (internal) {
            throw new Error("internal wakeups are only supported when target is 'main'");
          }
          await api.runtime.sendThreadMessage(owner as ThreadId, text);
        } else {
          throw new Error(`Invalid target owner: ${owner}`);
        }
      };

      const claimForDispatch = (id: string): boolean => {
        const res = db
          .prepare(
            "UPDATE scheduled_messages SET status = 'dispatching', error = NULL WHERE id = ? AND status = 'pending'",
          )
          .run(id);
        return Number(res.changes ?? 0) === 1;
      };

      const flushDue = (): Promise<void> => {
        if (flushing || stopping || !db.isOpen) return Promise.resolve();
        flushing = true;
        const run = (async () => {
          try {
            const nowIso = new Date().toISOString();
            const due = db
              .prepare(
                `SELECT * FROM scheduled_messages
                 WHERE status = 'pending' AND send_at <= ?
                 ORDER BY send_at ASC LIMIT 10`,
              )
              .all(nowIso) as unknown as ScheduledRow[];

            for (const row of due) {
              if (stopping || !db.isOpen) break;
              if (!claimForDispatch(row.id)) continue;
              if (shouldCancelForHumanReply(row)) {
                if (db.isOpen) {
                  db.prepare(
                    "UPDATE scheduled_messages SET status = 'cancelled', error = NULL WHERE id = ? AND status = 'dispatching'",
                  ).run(row.id);
                }
                anchorEpochs.delete(row.id);
                if (!stopping) api.emitUpdate("main");
                continue;
              }
              let cancelledBeforeExec = false;
              const shouldExecute =
                row.cancel_on_human_reply === 1 && row.internal === 1
                  ? () => {
                      if (shouldCancelForHumanReply(row)) {
                        cancelledBeforeExec = true;
                        return false;
                      }
                      return true;
                    }
                  : undefined;
              try {
                await dispatchTarget(row.target_owner, row.text, row.internal === 1, {
                  ...(row.internal !== 1 && row.target_owner === "main"
                    ? { actor: "scheduled" }
                    : {}),
                  ...(shouldExecute ? { shouldExecute } : {}),
                });
                if (db.isOpen) {
                  if (cancelledBeforeExec) {
                    db.prepare(
                      "UPDATE scheduled_messages SET status = 'cancelled', error = NULL WHERE id = ? AND status = 'dispatching'",
                    ).run(row.id);
                  } else {
                    db.prepare(
                      "UPDATE scheduled_messages SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?",
                    ).run(new Date().toISOString(), row.id);
                  }
                }
                anchorEpochs.delete(row.id);
              } catch (err) {
                if (db.isOpen) {
                  if (stopping) {
                    db.prepare(
                      "UPDATE scheduled_messages SET status = 'pending' WHERE id = ? AND status = 'dispatching'",
                    ).run(row.id);
                  } else {
                    const msg = err instanceof Error ? err.message : String(err);
                    db.prepare(
                      "UPDATE scheduled_messages SET status = 'failed', error = ? WHERE id = ?",
                    ).run(msg.slice(0, 400), row.id);
                    anchorEpochs.delete(row.id);
                  }
                }
              }
              if (!stopping) api.emitUpdate("main");
            }
          } finally {
            flushing = false;
          }
        })();
        return trackInFlight(run);
      };

      api.registerService({
        start() {
          stopping = false;
          db.prepare(
            "UPDATE scheduled_messages SET status = 'pending' WHERE status = 'dispatching'",
          ).run();
          // Cancel any armed jobs that lost their anchor or were superseded while stopped.
          cancelPendingAfterHumanSeq(getLatestMainHumanSeq());
          // Rebuild in-memory human-input epoch anchors for surviving armed jobs so a
          // human reply queued while Main is busy after restart still cancels them.
          anchorEpochs.clear();
          const currentEpoch = api.runtime.getMainHumanInputEpoch();
          const survivingArmed = db
            .prepare(
              `SELECT id FROM scheduled_messages
               WHERE status = 'pending' AND cancel_on_human_reply = 1`,
            )
            .all() as unknown as { readonly id: string }[];
          for (const row of survivingArmed) {
            anchorEpochs.set(row.id, currentEpoch);
          }
          unsubscribeLedger = api.runtime.store.ledger.subscribe((entry) => {
            if (isMainHumanMessage(entry)) {
              cancelPendingAfterHumanSeq(entry.seq);
            }
          });
          unsubscribeHumanQueued = api.runtime.onMainHumanQueued((epoch) => {
            cancelPendingBeforeHumanEpoch(epoch);
          });
          timer = setInterval(() => {
            void flushDue();
          }, 1_000);
          timer.unref?.();
          void flushDue();
        },
        async stop() {
          stopping = true;
          if (unsubscribeLedger) {
            unsubscribeLedger();
            unsubscribeLedger = null;
          }
          if (unsubscribeHumanQueued) {
            unsubscribeHumanQueued();
            unsubscribeHumanQueued = null;
          }
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          while (inFlight.size > 0) {
            await Promise.allSettled([...inFlight]);
          }
        },
      });

      const scheduleMessage = (
        target: OwnerId,
        text: string,
        sendAtRaw: string,
        internal = false,
        cancelOnHumanReply = false,
      ): ScheduledRow => {
        const cleanText = text.trim();
        if (!cleanText) throw new Error("text is required");
        if (internal && target !== "main") {
          throw new Error("internal wakeups are only supported when target is 'main'");
        }
        const sendAt = parseSendAt(sendAtRaw);
        const anchorHumanSeq = cancelOnHumanReply ? getLatestMainHumanSeq() : null;
        const anchorEpoch = cancelOnHumanReply ? api.runtime.getMainHumanInputEpoch() : null;
        const id = `sch_${crypto.randomBytes(6).toString("hex")}`;
        const now = new Date().toISOString();
        db.prepare(
          `INSERT INTO scheduled_messages (id, target_owner, text, send_at, internal, cancel_on_human_reply, anchor_human_seq, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
        ).run(
          id,
          target,
          cleanText,
          sendAt,
          internal ? 1 : 0,
          cancelOnHumanReply ? 1 : 0,
          anchorHumanSeq,
          now,
        );
        if (anchorEpoch !== null) {
          anchorEpochs.set(id, anchorEpoch);
        }
        api.emitUpdate("main");
        return db
          .prepare("SELECT * FROM scheduled_messages WHERE id = ?")
          .get(id) as unknown as ScheduledRow;
      };

      const saveDraft = (title: string, text: string, target: OwnerId = "main"): DraftRow => {
        const id = `drf_${crypto.randomBytes(6).toString("hex")}`;
        const now = new Date().toISOString();
        db.prepare(
          "INSERT INTO saved_drafts (id, target_owner, title, text, updated_at) VALUES (?, ?, ?, ?, ?)",
        ).run(id, target, title.trim() || text.trim().slice(0, 40), text, now);
        api.emitUpdate("main");
        return db.prepare("SELECT * FROM saved_drafts WHERE id = ?").get(id) as unknown as DraftRow;
      };

      api.registerTool(
        {
          name: "schedule_message",
          description:
            "Schedule a wakeup or prompt to send later on Main, a Branch, or a Worker (supports ISO timestamps or +15m, +2h). Defaults to internal=true for 'main' (no visible human chat bubble; honors <silent/> replies) and false for Branch/Worker targets. Pass cancel_on_human_reply=true for timeout-to-proceed defaults that cancel silently if the user replies on Main first.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["text", "send_at"],
            properties: {
              text: { type: "string" },
              send_at: {
                type: "string",
                description: "ISO timestamp or relative duration (+30s, +15m, +2h, +1d).",
              },
              target: { type: "string", description: "Target owner ID (default 'main')." },
              internal: {
                type: "boolean",
                description:
                  "Only valid when target is 'main' (defaults to true for 'main', false for threads). Wakes Main internally without creating a visible human chat bubble and suppresses <silent/> replies. Set false only for user-visible scheduled prompts.",
              },
              cancel_on_human_reply: {
                type: "boolean",
                description:
                  "When true, records Main's latest human-message ledger sequence at schedule time (anchor_human_seq) and silently cancels this scheduled message if any newer human message arrives on Main before it fires. Persisted across restarts. Only genuine human messages cancel it (not assistant replies, system/worker wakes, internal wakeups, or wiki commits).",
              },
            },
          },
        },
        (_claims, args) => {
          const rawTarget = String(args["target"] ?? "main").trim() || "main";
          const target: OwnerId = rawTarget === "main" ? "main" : (rawTarget as ThreadId);
          const hasExplicitInternal =
            Object.hasOwn(args, "internal") && args["internal"] !== undefined;
          const internal = hasExplicitInternal ? Boolean(args["internal"]) : target === "main";
          if (internal && target !== "main") {
            throw new Error("internal wakeups are only supported when target is 'main'");
          }
          const rawCancel = args["cancel_on_human_reply"];
          if (rawCancel !== undefined && typeof rawCancel !== "boolean") {
            throw new Error("cancel_on_human_reply must be a boolean");
          }
          const cancelOnHumanReply = rawCancel === true;
          return scheduleMessage(
            target,
            String(args["text"] ?? ""),
            String(args["send_at"] ?? ""),
            internal,
            cancelOnHumanReply,
          );
        },
      );

      api.registerTool(
        {
          name: "drafts_save",
          description: "Save a message draft for later manual review and sending.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            required: ["text"],
            properties: {
              title: { type: "string" },
              text: { type: "string" },
              target: { type: "string" },
            },
          },
        },
        (_claims, args) => {
          const rawTarget = String(args["target"] ?? "main").trim();
          const target: OwnerId = rawTarget === "main" ? "main" : (rawTarget as ThreadId);
          return saveDraft(String(args["title"] ?? ""), String(args["text"] ?? ""), target);
        },
      );

      api.registerView(
        {
          id: "main",
          title: "Scheduled & Drafts",
          description: "Delayed messages and cross-client drafts",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const scheduled = db
            .prepare("SELECT * FROM scheduled_messages ORDER BY status ASC, send_at ASC LIMIT 40")
            .all() as unknown as ScheduledRow[];
          const drafts = db
            .prepare("SELECT * FROM saved_drafts ORDER BY updated_at DESC LIMIT 40")
            .all() as unknown as DraftRow[];

          const items: ExtensionViewItem[] = [
            ...scheduled.map((s) => ({
              id: s.id,
              label: `[${s.status}] ${s.target_owner} @ ${s.send_at.slice(0, 19)}Z`,
              badge: s.internal === 1 ? "internal" : "scheduled",
              description: s.text.slice(0, 80),
              detailMarkdown: [
                `## Scheduled ${s.id}`,
                `- Target: \`${s.target_owner}\``,
                `- Delivery: ${s.internal === 1 ? "internal wakeup" : "visible message"}`,
                ...(s.cancel_on_human_reply === 1
                  ? [
                      `- Cancel on human reply: yes (after ledger #${s.anchor_human_seq ?? "unknown"})`,
                    ]
                  : []),
                `- Send at: ${s.send_at}`,
                `- Status: \`${s.status}\``,
                ...(s.error ? [`- Error: ${s.error}`] : []),
                "",
                s.text,
              ].join("\n"),
              actions:
                s.status === "pending"
                  ? [
                      {
                        id: "send_now",
                        label: "Send Now",
                        key: "r",
                        style: "primary" as const,
                        payload: { id: s.id },
                      },
                      {
                        id: "cancel",
                        label: "Cancel",
                        key: "d",
                        style: "danger" as const,
                        payload: { id: s.id },
                      },
                    ]
                  : [],
            })),
            ...drafts.map((d) => ({
              id: d.id,
              label: `Draft: ${d.title}`,
              badge: d.target_owner,
              description: d.text.slice(0, 80),
              detailMarkdown: `## Draft: ${d.title}\n- Target: \`${d.target_owner}\`\n- Updated: ${d.updated_at}\n\n${d.text}`,
              actions: [
                {
                  id: "send_draft",
                  label: "Send Now",
                  key: "r",
                  style: "primary" as const,
                  payload: { id: d.id },
                },
                {
                  id: "delete_draft",
                  label: "Delete",
                  key: "d",
                  style: "danger" as const,
                  payload: { id: d.id },
                },
              ],
            })),
          ];

          return {
            kind: "list_detail",
            title: "Scheduled Send & Drafts",
            summary: `${scheduled.filter((s) => s.status === "pending").length} scheduled · ${drafts.length} draft(s)`,
            emptyMessage:
              "No scheduled messages or drafts. Press [n] to schedule a prompt or [w] to save a draft.",
            items,
            globalActions: [
              {
                id: "schedule",
                label: "Schedule",
                key: "n",
                style: "primary",
                fields: [
                  {
                    name: "sendAt",
                    label: "When (+15m or ISO)",
                    kind: "text",
                    required: true,
                    placeholder: "+15m",
                  },
                  {
                    name: "target",
                    label: "Target (main or thr_...)",
                    kind: "text",
                    defaultValue: "main",
                  },
                  { name: "text", label: "Message", kind: "textarea", required: true },
                ],
              },
              {
                id: "draft",
                label: "New Draft",
                key: "w",
                fields: [
                  { name: "title", label: "Title", kind: "text", placeholder: "Short label" },
                  { name: "text", label: "Draft text", kind: "textarea", required: true },
                ],
              },
            ],
          };
        },
      );

      api.registerAction("schedule", (payload) => {
        const target = (String(payload["target"] ?? "main").trim() || "main") as OwnerId;
        const row = scheduleMessage(
          target,
          String(payload["text"] ?? ""),
          String(payload["sendAt"] ?? ""),
        );
        return { ok: true, message: `Scheduled ${row.id} for ${row.send_at}.`, refresh: true };
      });

      api.registerAction("draft", (payload) => {
        const row = saveDraft(String(payload["title"] ?? ""), String(payload["text"] ?? ""));
        return { ok: true, message: `Saved draft ${row.id}.`, refresh: true };
      });

      api.registerAction("cancel", (payload) => {
        const id = String(payload["id"] ?? "");
        db.prepare(
          "UPDATE scheduled_messages SET status = 'cancelled' WHERE id = ? AND status = 'pending'",
        ).run(id);
        anchorEpochs.delete(id);
        api.emitUpdate("main");
        return { ok: true, message: `Cancelled ${id}.`, refresh: true };
      });

      api.registerAction("send_now", async (payload) => {
        if (stopping || !db.isOpen) {
          return { ok: false, message: "Scheduled send is shutting down.", refresh: true };
        }
        const id = String(payload["id"] ?? "");
        const row = db.prepare("SELECT * FROM scheduled_messages WHERE id = ?").get(id) as
          | ScheduledRow
          | undefined;
        if (!row) return { ok: false, message: "Scheduled message not found" };
        if (!claimForDispatch(id)) {
          return {
            ok: false,
            message: `Scheduled message ${id} is no longer pending`,
            refresh: true,
          };
        }
        const manualDispatch = (async (): Promise<
          | { ok: true; message: string; refresh: true }
          | { ok: false; message: string; refresh: true }
        > => {
          try {
            await dispatchTarget(
              row.target_owner,
              row.text,
              row.internal === 1,
              row.internal !== 1 && row.target_owner === "main"
                ? { actor: "scheduled" }
                : undefined,
            );
            if (db.isOpen) {
              db.prepare(
                "UPDATE scheduled_messages SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?",
              ).run(new Date().toISOString(), id);
            }
            anchorEpochs.delete(id);
          } catch (err) {
            if (stopping) {
              if (db.isOpen) {
                db.prepare(
                  "UPDATE scheduled_messages SET status = 'pending' WHERE id = ? AND status = 'dispatching'",
                ).run(id);
              }
              if (!stopping) api.emitUpdate("main");
              return { ok: false, message: `Deferred ${id} during shutdown.`, refresh: true };
            }
            const msg = err instanceof Error ? err.message : String(err);
            if (db.isOpen) {
              db.prepare(
                "UPDATE scheduled_messages SET status = 'failed', error = ? WHERE id = ?",
              ).run(msg.slice(0, 400), id);
            }
            anchorEpochs.delete(id);
            api.emitUpdate("main");
            return { ok: false, message: msg, refresh: true };
          }
          if (!stopping) api.emitUpdate("main");
          return { ok: true, message: `Sent ${id} to ${row.target_owner}.`, refresh: true };
        })();
        return trackInFlight(manualDispatch);
      });

      api.registerAction("send_draft", async (payload) => {
        const id = String(payload["id"] ?? "");
        const row = db.prepare("SELECT * FROM saved_drafts WHERE id = ?").get(id) as
          | DraftRow
          | undefined;
        if (!row) return { ok: false, message: "Draft not found" };
        db.prepare("DELETE FROM saved_drafts WHERE id = ?").run(id);
        await dispatchTarget(row.target_owner, row.text, false);
        api.emitUpdate("main");
        return { ok: true, message: `Sent draft ${id}.`, refresh: true };
      });

      api.registerAction("delete_draft", (payload) => {
        const id = String(payload["id"] ?? "");
        db.prepare("DELETE FROM saved_drafts WHERE id = ?").run(id);
        api.emitUpdate("main");
        return { ok: true, message: `Deleted draft ${id}.`, refresh: true };
      });

      api.registerCommand(
        {
          name: "scheduled",
          description: "Schedule delayed messages or manage saved drafts",
          usage:
            "fk scheduled [list | add [--cancel-on-human-reply] <+15m|ISO> <text> | cancel <id> | draft <text>]",
        },
        (args) => {
          const sub = args[0] ?? "list";
          if (sub === "add") {
            const rest = args.slice(1);
            let cancelOnHumanReply = false;
            if (rest[0] === "--cancel-on-human-reply") {
              cancelOnHumanReply = true;
              rest.shift();
            }
            if (rest[0] && rest[1]) {
              const row = scheduleMessage(
                "main",
                rest.slice(1).join(" "),
                rest[0]!,
                false,
                cancelOnHumanReply,
              );
              return { ok: true, output: `Scheduled ${row.id} for ${row.send_at}.` };
            }
          }
          if (sub === "cancel" && args[1]) {
            db.prepare(
              "UPDATE scheduled_messages SET status = 'cancelled' WHERE id = ? AND status = 'pending'",
            ).run(args[1]!);
            anchorEpochs.delete(args[1]!);
            api.emitUpdate("main");
            return { ok: true, output: `Cancelled ${args[1]}.` };
          }
          if (sub === "draft" && args[1]) {
            const row = saveDraft("", args.slice(1).join(" "));
            return { ok: true, output: `Saved draft ${row.id}.` };
          }
          const rows = db
            .prepare(
              "SELECT * FROM scheduled_messages WHERE status = 'pending' ORDER BY send_at ASC",
            )
            .all() as unknown as ScheduledRow[];
          const drafts = db
            .prepare("SELECT * FROM saved_drafts ORDER BY updated_at DESC")
            .all() as unknown as DraftRow[];
          const lines = [
            ...rows.map((r) => `${r.id}  [scheduled ${r.send_at}]  ${r.target_owner}: ${r.text}`),
            ...drafts.map((d) => `${d.id}  [draft]  ${d.target_owner}: ${d.title}`),
          ];
          return {
            ok: true,
            output: lines.length > 0 ? lines.join("\n") : "No scheduled messages or drafts.",
          };
        },
      );
    },
  };
}
