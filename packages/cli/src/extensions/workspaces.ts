import fs from "node:fs";
import path from "node:path";
import type {
  ArtifactRef,
  ExtensionViewItem,
  ExtensionViewPayload,
  ThreadId,
} from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

interface WorkspaceRow {
  thread_id: string;
  path: string;
  status: "active" | "reaped";
  created_at: string;
  reaped_at: string | null;
}

export const MAX_WORKSPACE_ARTIFACT_BYTES = 50 * 1024 * 1024;
const OPEN_NOFOLLOW_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

function isPathInside(parentDir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidate));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Best-effort cleanup of stray background processes whose working directory is under `targetDir`
 * before removing a thread's private workspace (Linux `/proc` scan; never kills self or parent).
 */
function killProcessesWithCwdUnder(targetDir: string): number {
  if (process.platform !== "linux") return 0;
  const resolvedTarget = path.resolve(targetDir);
  const selfPid = process.pid;
  const parentPid = process.ppid;
  let killed = 0;

  let entries: string[];
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return 0;
  }

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid === selfPid || pid === parentPid || pid <= 1) continue;
    try {
      const cwd = fs.readlinkSync(`/proc/${name}/cwd`);
      if (cwd === resolvedTarget || isPathInside(resolvedTarget, cwd)) {
        process.kill(pid, "SIGTERM");
        killed++;
      }
    } catch {
      // Process exited or owned by another user; ignore.
    }
  }
  return killed;
}

function directoryStats(dir: string): { readonly files: number; readonly bytes: number } {
  if (!fs.existsSync(dir)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  const stack = [dir];
  while (stack.length > 0 && files < 2000) {
    const cur = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        files++;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // ignore
        }
      }
    }
  }
  return { files, bytes };
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Built-in `workspaces` extension:
 * - Creates a private per-thread folder `<dataDir>/workspaces/<threadId>` when a thread
 *   forks with `workspace: "private"` or without an explicit project `cwd`.
 * - Preserves landed file artifacts into Pitchfork's
 *   content-addressed `blobs/` store during `thread.before_land`.
 * - Kills lingering processes under the folder and removes it during `thread.after_seal`.
 */
export function createWorkspacesExtension(): PitchforkExtension {
  return {
    id: "workspaces",
    name: "Thread Workspaces",
    version: "0.1.0",
    description:
      "Provision private per-worker folders, archive landed artifacts to blobs/, and reap folders on land or discard.",

    setup(api: ExtensionApi) {
      const db = api.openSqlite("workspaces");
      db.exec(`
        CREATE TABLE IF NOT EXISTS thread_workspaces (
          thread_id TEXT PRIMARY KEY,
          path TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          created_at TEXT NOT NULL,
          reaped_at TEXT
        );
      `);

      const workspacesRoot = path.join(api.runtime.store.dataDir, "workspaces");
      fs.mkdirSync(workspacesRoot, { recursive: true });

      const getWorkspace = (threadId: ThreadId): WorkspaceRow | null => {
        const row = db
          .prepare("SELECT * FROM thread_workspaces WHERE thread_id = ?")
          .get(threadId) as WorkspaceRow | undefined;
        return row ?? null;
      };

      const reapWorkspace = (
        threadId: ThreadId,
        dirPath?: string,
      ): { removed: boolean; killed: number } => {
        const row = getWorkspace(threadId);
        const target = dirPath ?? row?.path ?? path.join(workspacesRoot, threadId);
        if (!isPathInside(workspacesRoot, target)) {
          return { removed: false, killed: 0 };
        }
        const existed = fs.existsSync(target);
        const killed = existed ? killProcessesWithCwdUnder(target) : 0;
        if (existed) {
          try {
            fs.rmSync(target, { recursive: true, force: true });
          } catch {
            // best-effort removal
          }
        }
        if (row && row.status !== "reaped") {
          db.prepare(
            "UPDATE thread_workspaces SET status = 'reaped', reaped_at = ? WHERE thread_id = ?",
          ).run(new Date().toISOString(), threadId);
        }
        return { removed: existed, killed };
      };

      const pruneOrphans = (): number => {
        let pruned = 0;
        const rows = db
          .prepare("SELECT * FROM thread_workspaces WHERE status = 'active'")
          .all() as unknown as WorkspaceRow[];
        for (const row of rows) {
          const thread = api.runtime.store.ledger.getThread(row.thread_id as ThreadId);
          if (!thread || thread.status === "landed" || thread.status === "discarded") {
            const res = reapWorkspace(row.thread_id as ThreadId, row.path);
            if (res.removed || row.status === "active") pruned++;
          }
        }
        // Also sweep any untracked directories inside `<dataDir>/workspaces/` for sealed/missing threads.
        if (fs.existsSync(workspacesRoot)) {
          for (const entry of fs.readdirSync(workspacesRoot, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const thread = api.runtime.store.ledger.getThread(entry.name as ThreadId);
            if (!thread || thread.status === "landed" || thread.status === "discarded") {
              const res = reapWorkspace(
                entry.name as ThreadId,
                path.join(workspacesRoot, entry.name),
              );
              if (res.removed) pruned++;
            }
          }
        }
        if (pruned > 0) api.emitUpdate("main");
        return pruned;
      };

      // 1. Create private workspace when thread forks with workspace='private' or projectless (no cwd).
      api.onHook("thread.before_fork", (ctx) => {
        if (ctx.workspace === "worktree") return;
        const shouldCreate =
          ctx.workspace === "private" || (ctx.workspace !== "shared" && !ctx.cwd);
        if (!shouldCreate) return;

        const target = path.join(workspacesRoot, ctx.threadId);
        fs.mkdirSync(target, { recursive: true });
        db.prepare(
          `INSERT INTO thread_workspaces (thread_id, path, status, created_at)
           VALUES (?, ?, 'active', ?)
           ON CONFLICT(thread_id) DO UPDATE SET path = excluded.path, status = 'active', reaped_at = NULL`,
        ).run(ctx.threadId, target, new Date().toISOString());
        api.emitUpdate("main");

        return {
          action: "proceed",
          overrides: {
            cwd: target,
            envVars: { PITCHFORK_WORKSPACE: target },
          },
        };
      });

      // 2. Tell threads about their private workspace path during hydration.
      api.onHook("hydration.extend", (ctx) => {
        if (ctx.ownerId === "main") return;
        const row = getWorkspace(ctx.ownerId);
        if (!row || row.status !== "active") return;
        return {
          sections: [
            [
              "# Private Thread Workspace",
              `- Your private working directory is \`${row.path}\` (also set in \`PITCHFORK_WORKSPACE\`).`,
              "- This folder is reaped automatically when your thread is landed or discarded.",
              "- If you produce files that must survive landing, mention their paths so your supervisor can attach them in `thread_land` `artifacts` (Pitchfork copies them into durable `blobs/` before cleanup).",
            ].join("\n"),
          ],
          envVars: { PITCHFORK_WORKSPACE: row.path },
        };
      });

      // 3. Snapshot workspace artifact files into blobs/ before landing.
      api.onHook("thread.before_land", (ctx) => {
        const ws = getWorkspace(ctx.thread.id);
        let modified = false;
        const nextArtifacts: ArtifactRef[] = [];

        let realWsPath: string | null = null;
        if (ws && fs.existsSync(ws.path)) {
          try {
            realWsPath = fs.realpathSync(ws.path);
          } catch {
            realWsPath = null;
          }
        }

        for (const art of ctx.artifacts) {
          if (ws && realWsPath && art.kind === "file") {
            const candidate = path.isAbsolute(art.value)
              ? art.value
              : path.resolve(ws.path, art.value);
            if (fs.existsSync(candidate)) {
              let realCandidate: string | null = null;
              try {
                realCandidate = fs.realpathSync(candidate);
              } catch {
                realCandidate = null;
              }
              if (
                realCandidate &&
                (realCandidate === realWsPath || isPathInside(realWsPath, realCandidate))
              ) {
                let expectedStat: fs.Stats;
                try {
                  expectedStat = fs.lstatSync(realCandidate);
                } catch {
                  nextArtifacts.push(art);
                  continue;
                }
                if (
                  expectedStat.isSymbolicLink() ||
                  !expectedStat.isFile() ||
                  expectedStat.size > MAX_WORKSPACE_ARTIFACT_BYTES
                ) {
                  nextArtifacts.push(art);
                  continue;
                }
                let fd: number;
                try {
                  fd = fs.openSync(realCandidate, OPEN_NOFOLLOW_FLAGS);
                } catch {
                  nextArtifacts.push(art);
                  continue;
                }
                try {
                  const st = fs.fstatSync(fd);
                  if (
                    st.isFile() &&
                    st.dev === expectedStat.dev &&
                    st.ino === expectedStat.ino &&
                    st.size <= MAX_WORKSPACE_ARTIFACT_BYTES
                  ) {
                    const chunks: Buffer[] = [];
                    const chunk = Buffer.allocUnsafe(64 * 1024);
                    let total = 0;
                    let exceeded = false;
                    while (true) {
                      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
                      if (n === 0) break;
                      total += n;
                      if (total > MAX_WORKSPACE_ARTIFACT_BYTES) {
                        exceeded = true;
                        break;
                      }
                      chunks.push(Buffer.from(chunk.subarray(0, n)));
                    }
                    if (!exceeded) {
                      const payload = Buffer.concat(chunks, total);
                      const put = api.runtime.store.blobs.put(payload);
                      nextArtifacts.push({
                        kind: "blob",
                        value: put.blobHash,
                        label: art.label ?? path.relative(realWsPath, realCandidate),
                      });
                      modified = true;
                      continue;
                    }
                  }
                } finally {
                  fs.closeSync(fd);
                }
              }
            }
          }
          nextArtifacts.push(art);
        }

        return modified ? { action: "proceed", artifacts: nextArtifacts } : { action: "proceed" };
      });

      // 4. Reap private workspace (and stray processes) immediately when thread lands or is discarded.
      api.onHook("thread.after_seal", (ctx) => {
        const res = reapWorkspace(ctx.thread.id);
        if (res.removed) {
          api.emitUpdate("main");
        }
      });

      // Sweep orphaned workspaces on daemon startup.
      api.registerService({
        start() {
          pruneOrphans();
        },
        stop() {},
      });

      api.registerTool(
        {
          name: "workspaces_list",
          description: "List managed private worker workspaces and active Git worktrees.",
          supervisorOnly: true,
          inputSchema: {
            type: "object",
            properties: {
              include_reaped: { type: "boolean" },
            },
          },
        },
        (_claims, args) => {
          const includeReaped = args["include_reaped"] === true;
          const rows = (includeReaped
            ? db.prepare("SELECT * FROM thread_workspaces ORDER BY created_at DESC LIMIT 100").all()
            : db
                .prepare(
                  "SELECT * FROM thread_workspaces WHERE status = 'active' ORDER BY created_at DESC",
                )
                .all()) as unknown as WorkspaceRow[];
          return {
            workspacesRoot,
            workspaces: rows.map((r) => {
              const st = r.status === "active" ? directoryStats(r.path) : { files: 0, bytes: 0 };
              return {
                threadId: r.thread_id,
                path: r.path,
                status: r.status,
                files: st.files,
                bytes: st.bytes,
                createdAt: r.created_at,
                ...(r.reaped_at ? { reapedAt: r.reaped_at } : {}),
              };
            }),
          };
        },
      );

      api.registerView(
        {
          id: "main",
          title: "Workspaces",
          description: "Private per-worker workspaces reaped automatically on land or discard",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const rows = db
            .prepare(
              "SELECT * FROM thread_workspaces ORDER BY status ASC, created_at DESC LIMIT 50",
            )
            .all() as unknown as WorkspaceRow[];
          const activeCount = rows.filter((r) => r.status === "active").length;
          const items: ExtensionViewItem[] = rows.map((r) => {
            const thread = api.runtime.store.ledger.getThread(r.thread_id as ThreadId);
            const st = r.status === "active" ? directoryStats(r.path) : { files: 0, bytes: 0 };
            return {
              id: r.thread_id,
              label: `${r.thread_id} — ${thread?.title ?? "(missing thread)"}`,
              badge: r.status === "active" ? `${st.files}f · ${formatBytes(st.bytes)}` : "reaped",
              description: r.path,
              detailMarkdown: [
                `## ${r.thread_id}`,
                `- Path: \`${r.path}\``,
                `- Status: \`${r.status}\` (thread: \`${thread?.status ?? "unknown"}\`)`,
                `- Files: ${st.files} (${formatBytes(st.bytes)})`,
                `- Created: ${r.created_at}`,
                ...(r.reaped_at ? [`- Reaped: ${r.reaped_at}`] : []),
              ].join("\n"),
              actions:
                r.status === "active"
                  ? [
                      {
                        id: "reap",
                        label: "Reap Now",
                        key: "d",
                        style: "danger",
                        confirm: `Delete workspace folder for ${r.thread_id}?`,
                        payload: { threadId: r.thread_id },
                      },
                    ]
                  : [],
            };
          });
          return {
            kind: "list_detail",
            title: "Worker Workspaces",
            summary: `${activeCount} active · root: ${workspacesRoot}`,
            emptyMessage:
              "No private thread workspaces yet. Fork a projectless thread or pass workspace='private'.",
            items,
            globalActions: [{ id: "prune", label: "Prune Orphans", key: "p", style: "primary" }],
          };
        },
      );

      api.registerAction("prune", () => {
        const pruned = pruneOrphans();
        return { ok: true, message: `Pruned ${pruned} orphaned workspace(s).`, refresh: true };
      });

      api.registerAction("reap", (payload) => {
        const tid = String(payload["threadId"] ?? "").trim();
        if (!tid) return { ok: false, message: "threadId is required" };
        const res = reapWorkspace(tid as ThreadId);
        api.emitUpdate("main");
        return {
          ok: true,
          message: res.removed
            ? `Removed workspace for ${tid} (killed ${res.killed} stray process(es)).`
            : `Workspace for ${tid} was already absent.`,
          refresh: true,
        };
      });

      api.registerCommand(
        {
          name: "workspaces",
          description: "Inspect or prune private per-worker workspaces",
          usage: "fk workspaces [list | prune]",
        },
        (args) => {
          const sub = args[0] ?? "list";
          if (sub === "prune") {
            const pruned = pruneOrphans();
            return { ok: true, output: `Pruned ${pruned} orphaned workspace(s).` };
          }
          const rows = db
            .prepare(
              "SELECT * FROM thread_workspaces ORDER BY status ASC, created_at DESC LIMIT 50",
            )
            .all() as unknown as WorkspaceRow[];
          if (rows.length === 0) return { ok: true, output: "No managed thread workspaces." };
          const lines = rows.map((r) => {
            const st = r.status === "active" ? directoryStats(r.path) : { files: 0, bytes: 0 };
            return `${r.thread_id}  [${r.status}]  ${st.files}f ${formatBytes(st.bytes)}  ${r.path}`;
          });
          return { ok: true, output: lines.join("\n") };
        },
      );
    },
  };
}
