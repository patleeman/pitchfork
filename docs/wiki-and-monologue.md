# Wiki and Monologue

The Tree Wiki is living memory. It is Git-backed Markdown. Agents
inherit it automatically. Monologue keeps it and the Ledger tidy on
its own.

## Taxonomy

| Path         | Job                                             |
| ------------ | ----------------------------------------------- |
| `/root.md`   | Root rules and defaults.                        |
| `/roles/`    | Seats: Main, supervisor, worker, reviewer.      |
| `/domains/`  | Craft and hosts: writing, design, local models. |
| `/projects/` | One page per repo: goal, rules, verification.   |
| `/skills/`   | Runbooks agents load on demand.                 |

A page inherits rules from its ancestors. A child page overrides a
parent only on the keys it sets. Upward-only authorship means a leaf
Worker proposes edits; it cannot author root rules directly.

## Proposals and review

Agents propose Wiki edits with `wiki_propose`. Proposals land in a
grouped review. Approve or reject the group as a whole:

```sh
fk wiki pending
fk wiki approve <id>
fk wiki reject <id>
```

Run `fk wiki lint` to check links, mounts, and schema before a
proposal lands. `fk wiki tree` and `fk wiki read <path>` inspect the
tree.

## Mounts

A Project mounts the pages it needs. A mount shows the inherited
chain for that Project. Mounts keep a Worker from seeing unrelated
project rules. They do not copy pages.

## Wiki-cull

`wiki-cull` is an autonomous extension. It scans the Wiki for stale,
duplicate, or orphaned pages and proposes batches. A human approves
the batch before any page changes. Root and `/monologue/` pages stay
protected from deletion. Cull runs only after a proposal passes the
linter.

## Internal Monologue

Monologue is a background loop. It reads the Ledger and the Wiki,
writes short notes, and escalates only what needs a human. It stays
silent by default: no chat bubble, no badge, Ledger only.

- **Two-round cap.** A Monologue loop runs at most two rounds, then
  stops and reports. It does not spin.
- **Silent sweeps.** Routine upkeep ends with a silent reply. It
  writes to `/monologue/notes.md` and the Ledger.
- **Roster and notes.** `/monologue/roster.md` lists standing
  playbooks. `/monologue/notes.md` carries short notes between runs.

> **Rolling out.** The v0.1 target routes Monologue escalations
> through `ask_human` and the Attention Dock. Today, Monologue
> notices appear inline in Desktop only. See
> [Communication](communication.md).

Disable Monologue in Settings for a fresh install. Enable it after
you trust the sweep behavior on your data.
