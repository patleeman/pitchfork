# Concepts

Pitchfork keeps one continuous trunk. You talk on Main. Background work
runs in isolated Workers. History never rewrites.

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
Project filter in the left rail to show only that project's turns. A
Branch forks off Main for a side discussion. `/back` returns to Main
and keeps the Branch open.

## Branches and Workers

A Branch is interactive. You steer it directly. A Worker is autonomous.
It runs in an isolated Git worktree, reports back, and waits for
verification.

| Role         | Job                                             |
| ------------ | ----------------------------------------------- |
| `worker`     | Do a scoped task and report back.               |
| `supervisor` | Split work, check results, and land clean work. |
| `reviewer`   | Audit a diff independently before landing.      |

Only the owning supervisor verifies and lands a Worker. Workers and
reviewers cannot land themselves.

## Projects

A Project groups work in Main. Click a Project in the left rail to
filter Main and clear its quiet-update dot. The inline header strip
shows state (`Active`, `Parked`, or `Done`), delegated work, and the
goal.

## Ledger

The Ledger is append-only history. `fkd` writes events to SQLite in WAL
mode and never rewrites them. Triggers block updates and deletes. Search
indexes the Ledger, but the Ledger stays the source of truth.

## Tree Wiki

The Tree Wiki stores living rules as Git-backed Markdown. Pages inherit
rules from their ancestors. A leaf Worker proposes edits upward and
cannot author root rules directly. See
[Wiki and Monologue](wiki-and-monologue.md).

## Trust and involvement

Wiki pages can set an involvement level. Choose the level that fits the
scope:

| Level       | Meaning                                    |
| ----------- | ------------------------------------------ |
| `hands-off` | Act on reversible work, then notify.       |
| `check-in`  | Confirm non-trivial plans and edits first. |
| `deep-pair` | Approve step by step.                      |

Always pause for irreversible external actions, money, and destructive
deletes. A stricter level in a child page overrides a looser parent
level.

## Communication in four tiers

Route every agent message by whether it needs your acknowledgment. See
[Communication](communication.md) for the full contract.

| Tier        | Behavior                                                                       |
| ----------- | ------------------------------------------------------------------------------ |
| 0 Silent    | `::silent` (or legacy `<silent/>`). Ledger only; no chat bubble.               |
| 1 Chat      | Plain prose on Main, optional `::next`, and at most one `::visual` card.       |
| 2 Needs you | `::ask{...}` or `ask_human` in the unified Attention Queue and Attention Dock. |
| 3 Urgent    | Tier 2 with `urgent: true`, routed through push notifications and quiet-hours. |

## What Pitchfork is not

Pitchfork has no global task pool, no standalone Inbox tab, no Scrubber,
and no `/tree` command. The built-in `tasks` extension is only the
per-owner composer send-next queue. Use Projects and Pages for human
tracking, and use the Attention Dock for items that need a decision,
approval, secret, or notice acknowledgment.
