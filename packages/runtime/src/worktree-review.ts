import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ThreadFileDiff, ThreadReviewFile } from "@pitchfork/core";

const MAX_LIST = 2 * 1024 * 1024;
const MAX_PATCH = 32 * 1024 * 1024;
const MAX_PREVIEW = 128 * 1024;

export interface WorktreeSnapshot {
  readonly fingerprint: string;
  readonly head: string;
  readonly base: string;
  readonly baseTree: string;
  readonly candidateTree: string;
  readonly files: readonly ThreadReviewFile[];
  preview(filePath: string): Omit<ThreadFileDiff, "revision">;
  patches(): Iterable<{ label: string; data: Buffer }>;
}

// Freeze all diff inputs as Git objects. Only the temporary index gets staged,
// so a review never changes the worker's staged selection.
export function captureWorktree(
  cwd: string,
  baseSha: string | undefined,
  targetRepoTop?: string,
): WorktreeSnapshot {
  function git(args: string[], index?: string, maxBuffer = MAX_PATCH, repoCwd = cwd): Buffer {
    return execFileSync("git", ["--literal-pathspecs", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd: repoCwd,
      timeout: 15_000,
      maxBuffer,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...(index ? { GIT_INDEX_FILE: index } : {}) },
    });
  }
  const head = git(["rev-parse", "HEAD"]).toString().trim();
  // Pre-migration worktrees have no stored base. Their first HEAD reflog
  // entry records the detached checkout created by git worktree add.
  const initialBase =
    baseSha ?? git(["reflog", "show", "--format=%H", "HEAD"]).toString().trim().split("\n").at(-1);
  if (!initialBase || !/^[0-9a-f]{40,64}$/.test(initialBase))
    throw new Error("Missing worktree base revision");
  // Resolve the effective base via git merge-base against the target repo HEAD
  // (or refs/heads/main when called standalone) so rebased worktrees match reviewers.
  let targetHead: string;
  try {
    if (targetRepoTop) {
      const worktreeCommonDir = fs.realpathSync(
        git(["rev-parse", "--path-format=absolute", "--git-common-dir"]).toString().trim(),
      );
      const targetCommonDir = fs.realpathSync(
        git(
          ["rev-parse", "--path-format=absolute", "--git-common-dir"],
          undefined,
          MAX_PATCH,
          targetRepoTop,
        )
          .toString()
          .trim(),
      );
      if (worktreeCommonDir !== targetCommonDir) {
        throw new Error(
          `Target repository common dir (${targetCommonDir}) does not match worktree common dir (${worktreeCommonDir})`,
        );
      }
    }
    targetHead = (
      targetRepoTop
        ? git(["rev-parse", "--verify", "HEAD^{commit}"], undefined, MAX_PATCH, targetRepoTop)
        : git(["rev-parse", "--verify", "refs/heads/main^{commit}"])
    )
      .toString()
      .trim();
  } catch (err) {
    throw new Error(
      `Cannot resolve worktree target revision for merge-base: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!/^[0-9a-f]{40,64}$/.test(targetHead)) {
    throw new Error("Cannot resolve worktree target revision for merge-base");
  }
  let base: string;
  try {
    base = git(["merge-base", head, targetHead]).toString().trim();
  } catch (err) {
    throw new Error(
      `Cannot resolve worktree merge-base between ${head} and ${targetHead}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!/^[0-9a-f]{40,64}$/.test(base)) {
    throw new Error(`Invalid worktree merge-base between ${head} and ${targetHead}`);
  }
  const indexPath = git(["rev-parse", "--path-format=absolute", "--git-path", "index"])
    .toString()
    .trimEnd();
  const scratch = fs.mkdtempSync(path.join(path.dirname(indexPath), "review-"));
  const index = path.join(scratch, "index");
  let staged: string;
  let tree: string;
  let untracked: Set<string>;
  try {
    fs.copyFileSync(indexPath, index);
    staged = git(["write-tree"], index).toString().trim();
    // A copied index can mask same-size edits within Git’s timestamp resolution.
    // Rebuild from the staged tree without inheriting cached file stats.
    fs.unlinkSync(index);
    git(["read-tree", staged], index);
    const list = (args: string[]) =>
      git([...args, "-z"], index, MAX_LIST)
        .toString()
        .split("\0")
        .filter(Boolean);
    untracked = new Set(list(["ls-files", "--others", "--exclude-standard"]));
    const modified = list(["diff", "--name-only", "--diff-filter=d", "--ignore-submodules=none"]);
    let bytes = 0;
    for (const file of [...untracked, ...modified]) {
      const stat = fs.lstatSync(path.join(cwd, file));
      if (stat.isDirectory()) throw new Error(`Cannot snapshot nested repository: ${file}`);
      if (!stat.isFile() && !stat.isSymbolicLink())
        throw new Error(`Unsupported worktree file: ${file}`);
      bytes += stat.size;
      if (bytes > MAX_PATCH) throw new Error("Working files exceed the 32 MiB review limit");
    }
    git(["add", "-A", "--", "."], index);
    tree = git(["write-tree"], index).toString().trim();
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  const baseTree = git(["rev-parse", `${base}^{tree}`])
    .toString()
    .trim();
  const fingerprint = [base, head, staged, tree].join(":");
  const diff = [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--ignore-submodules=none",
    "-M",
  ];
  const versions = [
    ["working", tree],
    ["staged", staged],
    [
      "committed",
      git(["rev-parse", head + "^{tree}"])
        .toString()
        .trim(),
    ],
  ] as const;
  const snapshots = versions.filter(
    ([, id], i) => versions.findIndex(([, other]) => other === id) === i,
  );
  const files: ThreadReviewFile[] = [];
  const previews = new Map<string, { file: ThreadReviewFile; args: string[] }>();
  const seen = new Set<string>();
  for (const [version, target] of snapshots) {
    // NUL delimiters keep tabs, spaces and line breaks in paths unambiguous.
    const raw = git(
      [...diff, "--raw", "--no-abbrev", "--numstat", "-z", base, target],
      undefined,
      MAX_LIST,
    )
      .toString()
      .split("\0");
    const names: { header: string; status: string; file: string; from?: string }[] = [];
    let i = 0;
    while (raw[i]?.startsWith(":")) {
      const header = raw[i++]!;
      const status = header.split(" ").at(-1)![0]!;
      const first = raw[i++]!;
      names.push(
        status === "R"
          ? { header, status, from: first, file: raw[i++]! }
          : { header, status, file: first },
      );
    }
    for (const { header, file, status, from } of names) {
      const [added, removed] = raw[i++]!.split("\t", 2);
      if (from) i += 2;
      // The raw header includes both blob IDs and modes. Skip identical changes across snapshots.
      const identity = [header, from, file].join("\0");
      if (seen.has(identity)) continue;
      seen.add(identity);
      const binary = added === "-";
      const entry: ThreadReviewFile = {
        path: file,
        binary,
        ...(version === "working" ? {} : { version, previewKey: version + "\0" + file }),
        status: binary
          ? "B"
          : status === "R"
            ? "R"
            : version === "working" && untracked.has(file)
              ? "?"
              : status === "A" || status === "D"
                ? status
                : "M",
        additions: binary ? 0 : Number(added),
        deletions: binary ? 0 : Number(removed),
      };
      files.push(entry);
      previews.set(entry.previewKey ?? file, {
        file: entry,
        args: [...diff, base, target, "--", ...(from ? [from] : []), file],
      });
    }
  }
  return {
    fingerprint,
    head,
    base,
    baseTree,
    candidateTree: tree,
    files,
    preview(key) {
      const preview = previews.get(key);
      if (!preview) throw new Error("File is not in this worktree review");
      const {
        file: { binary, path: filePath },
        args,
      } = preview;
      let data: Buffer;
      let truncated = false;
      try {
        data = git(args, undefined, MAX_PREVIEW);
      } catch (err) {
        const failure = err as { code?: string; stdout?: Buffer };
        if (failure.code !== "ENOBUFS" || !failure.stdout) throw err;
        truncated = true;
        data = failure.stdout;
      }
      return {
        path: filePath,
        binary,
        truncated,
        diff: data.subarray(0, MAX_PREVIEW).toString(),
      };
    },
    *patches() {
      // Also preserve intermediate versions overwritten by subsequent edits.
      for (const [version, target] of snapshots) {
        const label = version === "working" ? "worktree.patch" : `worktree-${version}.patch`;
        const data = git([
          ...diff,
          "--binary",
          "--full-index",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          base,
          target,
        ]);
        if (data.length) yield { label, data };
      }
    },
  };
}
