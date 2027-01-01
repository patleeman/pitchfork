# Concepts

Pitchfork keeps one continuous trunk. You talk on Main. Background work
runs as Workers. History never rewrites.

```mermaid
flowchart TD
  H[You] -->|talk| M[Main: one trunk]
  M -->|/fork| B[Branch: side chat]
  M -->|delegate| W[Worker: background agent]
  W -->|verify and land| M
  M --> P[Project]
  M --> L[Immutable Ledger]
  L --> WK[Tree Wiki]
```

## Main

Main is one continuous conversation. It has no per-project reset. Use a
Project filter to show only that project's turns. A Branch forks off
Main for a side discussion. `/back` returns to Main and keeps the Branch
open.

## Branches and Workers

A Branch is interactive. You steer it. A Worker is autonomous. It runs
in an isolated Git worktree, reports back, and waits for verification.

| Role         | Job                                             |
| ------------ | ----------------------------------------------- |
| `worker`     | Do a scoped task and report back.               |
| `supervisor` | Split work, check results, and land clean work. |
| `reviewer`   | Audit a diff independently before landing.      |

Only the owning supervisor verifies and lands a Worker. Workers and
reviewers cannot land themselves.

## Projects

A Project groups work in Main. Click a Project in the left rail to
filter Main. The header strip shows state, delegated work, and the goal.
Park a Project to quiet it. Done means finished.

## Ledger

The Ledger is append-only history. `fkd` writes events and never
rewrites them. Clients read the Ledger to rebuild Main. Search indexes
it, but the Ledger stays the source of truth.

## Tree Wiki

The Tree Wiki holds living rules in Git-backed Markdown. Agents inherit
rules from ancestors. A leaf Worker cannot author root rules. See
[Wiki and Monologue](wiki-and-monologue.md).

## Trust and involvement

Wiki pages set an involvement level. Pick the level before a task
starts.

| Level       | Meaning                                    |
| ----------- | ------------------------------------------ |
| `hands-off` | Act on reversible work, then notify.       |
| `check-in`  | Confirm non-trivial plans and edits first. |
| `deep-pair` | Approve step by step.                      |

Always block for irreversible external actions, money, and destructive
deletes. A higher level in a child page overrides a lower parent level.

## Communication in four tiers

Route every agent-to-human message by whether you must answer it.
See [Communication](communication.md) for the full contract.

| Tier        | Runs today                                      | v0.1 target                                        |
| ----------- | ----------------------------------------------- | -------------------------------------------------- |
| 0 Silent    | `<silent/>` in background replies; Ledger only. | `::silent` directive.                              |
| 1 Chat      | Plain prose on Main.                            | Plain prose, at most one `::visual` card.          |
| 2 Needs you | `ask_human` and inbox items.                    | `::ask{...}` plus `ask_human`; one Attention Dock. |
| 3 Urgent    | Push notifications.                             | Tier 2 plus one merged push layer.                 |

## What Pitchfork is not

Pitchfork has no standalone Inbox tab. It has no Scrubber. It has no
`/tree` command. Those names appear in old notes only. Use the
Attention Dock in the v0.1 target and the current inbox drawer in
today's build.
