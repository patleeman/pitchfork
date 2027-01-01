# Wiki and Monologue

The Tree Wiki is living memory stored as Git-backed Markdown. Agents
inherit rules automatically. Monologue is an optional background loop
that keeps notes and escalates issues clearly.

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
chain for that Project without copying pages or leaking unrelated
project rules to Workers.

## Wiki-cull

`wiki-cull` scans the Wiki for stale, duplicate, or orphaned pages and
creates reviewable batches. Root and `/monologue/` pages are protected
from deletion. Proposals must pass the linter before landing.

## Internal Monologue

Monologue starts **disabled** (`enabled: false`) on fresh installs.
Enable it in Settings when you want periodic background sweeps.
Existing installs with `enabled: true` keep their setting untouched.

When enabled, Monologue reads the Ledger and Wiki, writes short notes,
and stays silent by default:

- **Two-round cap.** Loops run at most two rounds, then stop.
- **Silent sweeps.** Routine upkeep replies `::silent` and writes to
  `/monologue/notes.md` and the Ledger.
- **Roster and notes.** `/monologue/roster.md` holds standing playbooks;
  `/monologue/notes.md` carries short notes between runs.
- **Escalation hierarchy.**
  - Quiet handoffs to Main use `monologue_escalate_to_main` (at most 2
    escalations per wake, with cooldown deduplication) for safe
    `hands-off` ops issues or active-worker problems Main can handle
    without interrupting you.
  - Human-facing decisions and notices use `ask_human` (`kind: "notice"`
    or `"decision"`, with `urgent: true` for Tier-3 push) in the
    Attention Dock.

See [Communication](communication.md) for the Attention Dock contract.
