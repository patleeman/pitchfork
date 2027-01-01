import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { ExtensionViewItem, ExtensionViewPayload } from "@pitchfork/core";
import { isThreadId } from "@pitchfork/core";
import type { ExtensionApi, PitchforkExtension } from "@pitchfork/runtime";

const run = promisify(execFile);

// Only managed checkouts have a recorded integration target. Never infer one
// from a branch name, the daemon cwd or a thread's lifecycle.
export async function threadGitState(
  worktree: string,
  source: string,
  base?: string,
): Promise<string> {
  async function git(cwd: string, ...args: string[]) {
    return (
      await run("git", ["--no-optional-locks", "--no-replace-objects", ...args], {
        cwd,
        timeout: 2000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
      })
    ).stdout.trim();
  }
  let state = "status unknown";
  try {
    const status = await git(
      worktree,
      "status",
      "--porcelain=v2",
      "--branch",
      "--untracked-files=normal",
    );
    state = status.split("\n").some((line) => !line.startsWith("# ")) ? "dirty" : "clean";
    const head = status.match(/^# branch\.oid ([a-f0-9]{40,64})$/m)?.[1];
    if (!head) return "HEAD missing · " + state;
    if (head === base) return "no commits · " + state;
    const target = await git(source, "rev-parse", "--verify", "HEAD^{commit}");
    if ((await git(worktree, "rev-parse", "--is-shallow-repository")) !== "false")
      return "merge unknown · " + state;
    if (base) await git(worktree, "merge-base", "--is-ancestor", base, head);
    const ancestor = await git(worktree, "merge-base", head, target);
    return (ancestor === head ? "merged" : "unmerged") + " · " + state;
  } catch {
    return "merge unknown · " + state;
  }
}

interface GitRepoSnapshot {
  readonly cwd: string;
  readonly repoTop: string;
  readonly branch: string;
  readonly head: string;
  readonly dirty: boolean;
  readonly files: readonly string[];
  readonly diffStat: string;
}

function runGit(cwd: string, args: readonly string[], maxBuffer = 2 * 1024 * 1024): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 6_000,
    maxBuffer,
  });
}

function inspectGitRepo(cwd: string): GitRepoSnapshot | null {
  const resolved = path.resolve(cwd);
  if (!fs.existsSync(resolved)) return null;
  let repoTop: string;
  try {
    repoTop = runGit(resolved, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    return null;
  }
  const branch = runGit(repoTop, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  const head = runGit(repoTop, ["rev-parse", "--short", "HEAD"]).trim();
  const statusRaw = runGit(repoTop, ["status", "--porcelain"]).trim();
  const files = statusRaw ? statusRaw.split(/\r?\n/).filter(Boolean) : [];
  let diffStat = "";
  try {
    diffStat = runGit(repoTop, ["diff", "--stat", "HEAD"]).trim();
  } catch {
    diffStat = "";
  }
  return {
    cwd: resolved,
    repoTop,
    branch,
    head,
    dirty: files.length > 0,
    files,
    diffStat,
  };
}

function inspectGhPr(cwd: string): Record<string, unknown> {
  try {
    const out = execFileSync(
      "gh",
      [
        "pr",
        "view",
        "--json",
        "number,title,state,isDraft,url,headRefName,baseRefName,mergeable,statusCheckRollup",
      ],
      {
        cwd: path.resolve(cwd),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 8_000,
      },
    );
    return { available: true, pr: JSON.parse(out) as unknown };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { available: false, message: msg.slice(0, 300) };
  }
}

/**
 * Built-in `git` extension:
 * Inspects git status, changed files, diffs, and GitHub PR status across active thread
 * checkouts and isolated worktrees.
 */
export function createGitToolsExtension(): PitchforkExtension {
  return {
    id: "git",
    name: "Git & PR Status",
    version: "0.1.0",
    description:
      "Inspect git status, diffs, and GitHub PR checks for active worktrees and repositories.",

    setup(api: ExtensionApi) {
      api.registerAction("thread_state", async ({ id }) => {
        if (typeof id !== "string" || !isThreadId(id)) return { ok: false };
        const meta = api.runtime.getManagedWorktree(id);
        const thread = api.runtime.store.ledger.getThread(id);
        if (!meta) return { ok: true, data: thread?.baseSha ? "worktree missing" : undefined };
        return {
          ok: true,
          data: await threadGitState(meta.worktreeDir, meta.repoTop, thread?.baseSha),
        };
      });
      const resolveTargetCwd = (raw?: string): string => {
        if (raw && raw.trim()) return path.resolve(raw.trim());
        return api.runtime.config.defaultCwd ?? process.cwd();
      };

      api.registerTool(
        {
          name: "git_status",
          description:
            "Inspect git branch, HEAD, changed files, and diffstat for a repository or worker worktree.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            properties: {
              cwd: {
                type: "string",
                description: "Optional repo or worktree directory (defaults to daemon cwd).",
              },
            },
          },
        },
        (_claims, args) => {
          const target = resolveTargetCwd(
            typeof args["cwd"] === "string" ? args["cwd"] : undefined,
          );
          const snap = inspectGitRepo(target);
          if (!snap) throw new Error(`Not a Git repository: ${target}`);
          return snap;
        },
      );

      api.registerTool(
        {
          name: "git_diff",
          description:
            "Read the current git diff for a repository or worker worktree (optionally for one file).",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            properties: {
              cwd: { type: "string" },
              file: { type: "string" },
              staged: { type: "boolean" },
            },
          },
        },
        (_claims, args) => {
          const target = resolveTargetCwd(
            typeof args["cwd"] === "string" ? args["cwd"] : undefined,
          );
          const snap = inspectGitRepo(target);
          if (!snap) throw new Error(`Not a Git repository: ${target}`);
          const gitArgs = ["diff", ...(args["staged"] === true ? ["--cached"] : ["HEAD"])];
          if (typeof args["file"] === "string" && args["file"].trim()) {
            gitArgs.push("--", args["file"].trim());
          }
          const diff = runGit(snap.repoTop, gitArgs);
          const truncated = diff.length > 32_000;
          return {
            repoTop: snap.repoTop,
            branch: snap.branch,
            truncated,
            diff: truncated ? `${diff.slice(0, 32_000)}\n... [truncated]` : diff,
          };
        },
      );

      api.registerTool(
        {
          name: "git_pr_status",
          description:
            "Inspect GitHub pull request status and CI checks via `gh pr view` for a repo branch.",
          supervisorOnly: false,
          inputSchema: {
            type: "object",
            properties: {
              cwd: { type: "string" },
            },
          },
        },
        (_claims, args) => {
          const target = resolveTargetCwd(
            typeof args["cwd"] === "string" ? args["cwd"] : undefined,
          );
          return inspectGhPr(target);
        },
      );

      api.registerView(
        {
          id: "main",
          title: "Git",
          description: "Git status and diffs across active worker checkouts and worktrees",
          kind: "list_detail",
        },
        (): ExtensionViewPayload => {
          const seen = new Set<string>();
          const items: ExtensionViewItem[] = [];

          const candidates: { label: string; cwd: string }[] = [];
          if (api.runtime.config.defaultCwd) {
            candidates.push({ label: "Default workspace", cwd: api.runtime.config.defaultCwd });
          }
          for (const t of api.runtime.store.ledger.listThreads({
            statuses: [
              "active",
              "waiting_approval",
              "waiting_human",
              "waiting_children",
              "ready_to_land",
            ],
            limit: 40,
          })) {
            if (t.cwd) candidates.push({ label: `${t.id} · ${t.title}`, cwd: t.cwd });
          }

          for (const c of candidates) {
            const snap = inspectGitRepo(c.cwd);
            if (!snap || seen.has(snap.repoTop)) continue;
            seen.add(snap.repoTop);
            items.push({
              id: snap.repoTop,
              label: `${c.label} (${snap.branch} @ ${snap.head})`,
              badge: snap.dirty ? `${snap.files.length} changed` : "clean",
              description: snap.repoTop,
              detailMarkdown: [
                `## ${snap.repoTop}`,
                `- Branch: \`${snap.branch}\` (\`${snap.head}\`)`,
                `- Status: ${snap.dirty ? `${snap.files.length} changed file(s)` : "clean"}`,
                ...(snap.files.length > 0
                  ? ["", "### Changed files", "```", ...snap.files.slice(0, 40), "```"]
                  : []),
                ...(snap.diffStat ? ["", "### Diffstat", "```", snap.diffStat, "```"] : []),
              ].join("\n"),
            });
          }

          return {
            kind: "list_detail",
            title: "Git Status & Worktrees",
            summary: `${items.length} repo(s) tracked`,
            emptyMessage:
              "No Git repositories detected in active workers or default working directory.",
            items,
          };
        },
      );

      api.registerCommand(
        {
          name: "git",
          description: "Inspect git status, diffs, or GitHub PR checks",
          usage: "fk git [status [cwd] | diff [cwd] | pr [cwd]]",
        },
        (args) => {
          const sub = args[0] ?? "status";
          const target = resolveTargetCwd(args[1]);
          if (sub === "pr") {
            return { ok: true, output: JSON.stringify(inspectGhPr(target), null, 2) };
          }
          const snap = inspectGitRepo(target);
          if (!snap) return { ok: false, output: `Not a Git repository: ${target}` };
          if (sub === "diff") {
            const diff = runGit(snap.repoTop, ["diff", "HEAD"]);
            return { ok: true, output: diff || "(no uncommitted diff)" };
          }
          return {
            ok: true,
            output: [
              `${snap.repoTop} (${snap.branch} @ ${snap.head})`,
              ...(snap.files.length > 0 ? snap.files : ["(clean)"]),
            ].join("\n"),
          };
        },
      );
    },
  };
}
