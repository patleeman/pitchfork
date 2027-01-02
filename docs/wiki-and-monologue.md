# Wiki and Monologue

The Wiki is your agent's memory. Teach it rules in plain language, and
it keeps those rules organized on its own. Monologue is the quiet
background loop that maintains that memory. See
[Monologue](monologue.md) for the full loop.

## Teach rules naturally

Tell Main what you want it to remember. State the rule, the reason,
and when it applies:

> Always run the test suite before landing. If a test fails, send the
> work back and name the failing check.

Main proposes a Wiki edit with `wiki_propose`. Under `supervisor-auto`,
owned-scope proposals lint and commit automatically without pausing for
approval. Under review-gated scopes, the edit goes to a review group
that you approve or reject as a whole:

```sh
fk wiki pending
fk wiki approve <id|--all>
fk wiki reject <id|--all>
```

Use `fk wiki lint` before a proposal lands. Use `fk wiki tree` and
`fk wiki read <path>` to inspect the tree.

## How the Wiki stays organized

Pages inherit rules from their ancestors. A child page overrides a
parent only on the keys it sets. This keeps one source per rule.

The main paths are:

| Path         | Job                                             |
| ------------ | ----------------------------------------------- |
| `/root.md`   | Root rules and defaults.                        |
| `/roles/`    | Seats: Main, supervisor, worker, reviewer.      |
| `/domains/`  | Craft and hosts: writing, design, local models. |
| `/projects/` | One page per repo: goal, rules, verification.   |
| `/skills/`   | Runbooks agents load on demand.                 |

A Project page mounts the domain pages it needs. A mount shows the
inherited chain without copying pages or leaking unrelated project
rules to Workers.

## Self-maintenance

Supervisors propose, condense, and cull Wiki edits inside scopes they
own. `wiki-cull` scans for stale, duplicate, or orphaned pages and
creates reviewable batches. Root and `/monologue/` pages stay
protected from deletion. Proposals must pass the linter before
landing.

Leaf Workers cannot author Wiki edits. They propose upward and report
reusable notes in their final summary. Only supervisors verify and
land Wiki changes.

## Monologue, at a glance

Monologue starts disabled (`enabled: false`) on fresh installs.
Enable it in Settings when you want periodic background sweeps. It
runs at most two rounds, stays silent by default, and writes short
notes to `/monologue/notes.md` and the Ledger. Human-facing decisions
go to the Attention Dock, not to a chat flood.

See [Monologue](monologue.md) for cadence, cooldowns, and escalation.
See [Architecture](architecture.md) for the Git plumbing behind the
Wiki. See [Skills](skills.md) for on-demand runbooks.

## Good Wiki habits

- State rules as checkable actions, not wishes.
- Keep one rule in one place. Delete the duplicate when you move it.
- Name the scope: root, domain, project, or role.
- Let supervisors clean up. Do not hand-edit inherited rules.
