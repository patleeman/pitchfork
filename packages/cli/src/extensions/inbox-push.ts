import type { DatabaseSync } from "node:sqlite";
import type { CanonicalInboxItem } from "@pitchfork/core";
import type { ExtensionApi } from "@pitchfork/runtime";

export interface InboxNotification {
  severity: "urgent" | "warn" | "info";
  title: string;
  body: string;
  data: Record<string, string>;
}

export type Deliver = (destination: string, send: () => Promise<void>) => Promise<void>;

function notification(item: CanonicalInboxItem): InboxNotification {
  return {
    severity: item.priority === 10 ? "urgent" : item.priority === 20 ? "warn" : "info",
    title: item.title.replace(/[\r\n]/g, " ").slice(0, 120),
    body: item.body.slice(0, 500),
    data: { itemId: item.id, sourceKind: item.sourceKind, sourceId: item.sourceId.slice(0, 128) },
  };
}

/** Each extension owns its destinations and claims in its own WAL database. */
export function registerInboxPush(
  api: ExtensionApi,
  db: DatabaseSync,
  dispatch: (
    item: CanonicalInboxItem,
    payload: InboxNotification,
    deliver: Deliver,
    resuming: boolean,
  ) => Promise<void>,
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_push (
      item_id TEXT NOT NULL, source_version TEXT NOT NULL, due_at INTEGER NOT NULL,
      state TEXT NOT NULL, PRIMARY KEY (item_id, source_version)
    );
    CREATE INDEX IF NOT EXISTS inbox_push_pending ON inbox_push(item_id) WHERE state='pending';
    CREATE TABLE IF NOT EXISTS inbox_push_delivery (
      item_id TEXT NOT NULL, source_version TEXT NOT NULL, destination_id TEXT NOT NULL,
      state TEXT NOT NULL, attempted_at INTEGER NOT NULL,
      PRIMARY KEY (item_id, source_version, destination_id)
    );
  `);
  const pending = db.prepare("SELECT item_id FROM inbox_push WHERE state='pending'");
  const cancel = db.prepare("DELETE FROM inbox_push WHERE item_id=? AND state='pending'");
  const enqueue = db.prepare("INSERT OR IGNORE INTO inbox_push VALUES (?, ?, ?, 'pending')");
  const lookup = db.prepare(
    "SELECT due_at, state FROM inbox_push WHERE item_id=? AND source_version=?",
  );
  const finish = db.prepare(
    "UPDATE inbox_push SET state='done' WHERE item_id=? AND source_version=?",
  );
  const attempted = db.prepare(
    "SELECT 1 FROM inbox_push_delivery WHERE item_id=? AND source_version=? LIMIT 1",
  );
  const claim = db.prepare(
    "INSERT OR IGNORE INTO inbox_push_delivery VALUES (?, ?, ?, 'claimed', ?)",
  );
  const result = db.prepare(`UPDATE inbox_push_delivery SET state=?
    WHERE item_id=? AND source_version=? AND destination_id=?`);
  const { runtime } = api;
  const ledger = runtime.store.ledger;
  let enabled = false;
  let dirty = false;
  let running: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;

  function arm(at: number) {
    clearTimeout(timer);
    if (enabled && Number.isFinite(at)) {
      timer = setTimeout(schedule, Math.min(2_147_483_647, Math.max(0, at - Date.now())));
      timer.unref();
    }
  }

  async function scan() {
    let next = Infinity;
    const rows = ledger.listInboxItems({
      ownerId: "main",
      statuses: ["queued", "presented", "snoozed"],
    });
    const open = new Set(rows.map((row) => row.id));
    for (const { item_id } of pending.all()) {
      if (!open.has(String(item_id))) cancel.run(String(item_id));
    }
    for (const row of rows) {
      if (!enabled) break;
      const eligible = runtime.inboxNotificationAt(row);
      if (!Number.isFinite(eligible)) continue;
      const key = [row.id, row.sourceVersion] as const;
      const previous = lookup.get(...key);
      if (previous?.state === "done") continue;
      const due = previous
        ? Number(previous.due_at)
        : Date.now() + runtime.config.attention.pushGraceMs;
      if (!previous) enqueue.run(...key, due);
      const at = Math.max(due, eligible, runtime.interactiveIdleAt());
      if (at > Date.now()) {
        next = Math.min(next, at);
        continue;
      }

      // Re-read after every asynchronous gap, including individual network calls.
      let deferred = false;
      function current() {
        if (!enabled) return;
        const item = ledger.getInboxItem(row.id);
        if (
          !item ||
          item.sourceVersion !== row.sourceVersion ||
          item.status === "resolved" ||
          item.status === "dismissed"
        ) {
          cancel.run(row.id);
          return;
        }
        const ready = Math.max(runtime.inboxNotificationAt(item), runtime.interactiveIdleAt());
        if (ready <= Date.now()) return item;
        if (Number.isFinite(ready)) next = Math.min(next, ready);
      }
      const item = current();
      if (!item) continue;
      await dispatch(
        item,
        notification(item),
        async (id, send) => {
          if (deferred || !enabled) {
            deferred = true;
            return;
          }
          // Avoid expensive projection for rows without a configured destination.
          if (runtime.isProviderInboxItem(item)) await runtime.refreshInbox();
          const live = current();
          if (
            !live ||
            live.title !== item.title ||
            live.body !== item.body ||
            live.priority !== item.priority
          ) {
            if (live) dirty = true;
            deferred = true;
            return;
          }
          // A crash or an ambiguous network error consumes only this destination.
          if (!claim.run(...key, id, Date.now()).changes) return;
          try {
            await send();
            result.run("delivered", ...key, id);
          } catch (error) {
            result.run("failed", ...key, id);
            console.error("Inbox notification failed", api.extensionId, row.id, id, error);
          }
        },
        Boolean(attempted.get(...key)),
      );
      if (!deferred) finish.run(...key);
    }
    arm(next);
  }

  function schedule() {
    if (!enabled) return;
    dirty = true;
    running ??= Promise.resolve()
      .then(async () => {
        while (enabled && dirty) {
          dirty = false;
          await scan();
        }
      })
      .catch((error) => {
        console.error("Inbox notification scan failed", api.extensionId, error);
        arm(Date.now() + 5000);
      })
      .finally(() => {
        running = undefined;
        if (dirty) schedule();
      });
  }

  api.onEvent((event) => {
    if (
      event.type === "inbox_updated" ||
      (event.type === "extension_updated" && event.extensionId === "settings")
    )
      schedule();
  });
  api.registerService({
    start() {
      enabled = true;
      schedule();
    },
    async stop() {
      enabled = false;
      clearTimeout(timer);
      await running;
    },
  });
}
