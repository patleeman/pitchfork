# CLI and `fk-rex` Terminal Client

Run `fk` (or `fk tui` / `fk rex`) to launch the Rust `fk-rex` terminal client
(`apps/rex/`) attached to `fkd`. Build it once with:

```sh
cargo build --release --manifest-path apps/rex/Cargo.toml
```

Binary lookup order: `PITCHFORK_REX_BIN`, `apps/rex/target/release/fk-rex`,
`apps/rex/target/debug/fk-rex`, then `fk-rex` on `PATH`.

Use `fk --demo` for neutral offline demo data, `fk --theme light` (or `dark`)
for initial theme selection, `fk rex doctor` to probe terminal graphics and
`tmux allow-passthrough`, and `fk rex bench --entries 5000 --projects 200` to
benchmark Main timeline and ledger derivation.

The legacy Node `@pitchfork/tui` package has been retired.

## Main, Branches and Workers

Open the tree navigator with Ctrl+T, `/tree` or `/threads`. Main forms the
chronological trunk, with interactive Branches (`branch:`) and autonomous
Workers (`worker:`, `reviewer:`, `supervisor:`) attached where they were forked.

- Move with ↑/↓ and page with ←/→ or PgUp/PgDn. Press Ctrl+←/→ to fold or
  unfold a branch, or jump between parent and child nodes.
- Enter switches to Main, a Branch or a Worker. On a Main message, Enter opens
  the ledger at that sequence with up to 23 following entries. Scroll with ↑/↓
  and press Esc to return to the same row.
- Type directly to search loaded history. Press Ctrl+O to cycle filters, or
  Ctrl+U (`user`), Ctrl+T (`threads`) and Ctrl+A (`all`) to toggle directly.
  Failed includes interrupted Workers. Matching children stay visible with
  their ancestors. Esc clears search or exits.
- The tree loads up to 5,000 recent Branches and Workers and 500 Main messages.
  Press Ctrl+B for older messages when offered.
- Press Ctrl+W to close a live Branch, Ctrl+R to review a Worker or Branch, or
  Ctrl+D to request discard.

The live strip above the composer shows running, blocked, failed and ready
Workers (plus any queued Tasks backlog count). The footer keeps running Workers,
queued Tasks and Inbox badges separate even on narrow 46-column terminals.

The optional Git extension checks the selected managed worktree on demand.
Merged means the worktree commit is an ancestor of the source checkout's
current HEAD, including equality. Unmerged means the histories are related
but the source lacks that commit. Dirty includes untracked files. Missing
checkouts, missing refs and uncertain ancestry give no merge verdict.
These details never change the tree, search, filters or Worker status.

## Inbox and Review

Ctrl+A opens the Inbox. Read blocking items first, then decisions, reviews and
FYIs. Enter opens details or Review from the list. Reading leaves the item
pending. In details, use Enter to start answering a question and Enter again
to submit. For approvals, use `a` to allow or `d` to deny.

Open a grouped wiki proposal from Inbox or press Ctrl+R on a Worker or Branch
in Ctrl+T. In Review, press `f` for files, Enter to select, `v` for evidence,
`e` for an editor snapshot and `?` for available actions. Check the scope
before approving or rejecting a group. For landable work, `p` records a passed
check and `l` requests landing. Recording evidence alone leaves the decision
open.

## Branches, Tasks, Topics and Pages

- Ctrl+O (`/topics`) opens Topics — ongoing human workstreams. Enter resumes on
  Main, `f` forks a Branch, `p` parks or reactivates, `d` finishes, `x` drops
  and `c` toggles closed Topics.
- `/fork [prompt]` forks an interactive Branch off Main. Use `/back` (or Esc on
  an empty composer) to return to Main while keeping the Branch open. In `/tree`,
  Branches appear with `branch:` and Ctrl+W closes a live Branch. Inside a
  Branch, `/close [summary]` returns to Main and records the summary without
  waking Main.
- `/tasks [title]` opens the Task backlog or adds a queued Task. `/queue`
  manages queued and held prompts waiting for the active composer.
- Ctrl+P opens Pages. Search with `/`, open with Enter, comment with `c`,
  read comments with `o` and browse history with `v`. Preview a revision with
  Enter before using `R` to restore it.

## Mobile terminals

Design for 46 columns × 24 rows. Measure visible cells, including wide glyphs.
Wrap selected text and diff lines, scroll long bodies and reserve rows for
actions. Keep the selection and draft through redraws. Test that Enter from
the Inbox list opens the item without acting on it.

## Automation commands

| Command                                 | Purpose                                    |
| --------------------------------------- | ------------------------------------------ |
| `fk -p "Summarize the open tasks"`      | Send one prompt                            |
| `fk --mode rpc`                         | Exchange newline-delimited JSON over stdio |
| `fk ledger --search "deploy"`           | Search stored history                      |
| `fk thread list`, `fk thread read <id>` | Inspect Branches and Workers               |
| `fk inbox list`, `fk wiki pending`      | Inspect pending decisions                  |
| `fk ext list`, `fk mcp tools`           | Discover extensions and tools              |

See `fk --help` for commands and [operations](operations.md) for remote access.
