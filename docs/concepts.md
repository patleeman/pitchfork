# Concepts

Pitchfork keeps one continuous conversation on Main. Background work
runs in isolated Workers. History never rewrites.

```mermaid
flowchart TD
  H[You] -->|talk| M[Main conversation]
  M -->|side chat| B[Branch]
  M -->|delegate| W[Worker: background agent]
  W -->|check and land| M
  M --> P[Project]
  M --> L[History]
  L --> WK[Tree Wiki]
```

## Main

Main is one continuous conversation. It has no per-project reset. Use
a Project filter to show only that project's turns. A Branch forks
off Main for a side discussion. `/back` returns to Main and keeps the
Branch open.

Main stays free while Workers run. Ask for work. Pitchfork starts it
in the background and reports back. You do not wait for a turn to end.

## Branches and Workers

A Branch is interactive. You steer it directly. A Worker is
autonomous. It runs in its own copy of the project, reports back, and
waits for a check before landing.

| Role         | Job                                             |
| ------------ | ----------------------------------------------- |
| `worker`     | Do a scoped task and report back.               |
| `supervisor` | Split work, check results, and land clean work. |
| `reviewer`   | Audit a diff independently before landing.      |

Only the owning supervisor verifies and lands a Worker. Workers and
reviewers cannot land themselves. Read
[Fork and merge](fork-and-merge.md).

## Projects

A Project groups work in Main. Pick a Project in the left rail to
filter Main and clear its quiet-update dot. The header strip shows
state: `Active`, `Parked`, or `Done`, plus delegated work and the goal.

Projects are for human tracking. They are not a task pool. Use
[Projects and pages](projects-and-pages.md) for the full model.

## History

History keeps every event in order. A restart does not approve a
pending request. Nothing rewrites past events. Search reads history,
but history stays the source of truth. Read
[Architecture](architecture.md) for how it is stored.

## Tree Wiki

The Tree Wiki stores living rules as Markdown pages. Pages inherit
rules from their ancestors. A Worker proposes edits upward and cannot
write root rules directly. See
[Wiki and Monologue](wiki-and-monologue.md).

## Trust and involvement

Wiki pages can set an involvement level. Pick the level that fits the
scope:

| Level       | Meaning                                    |
| ----------- | ------------------------------------------ |
| `hands-off` | Act on reversible work, then notify.       |
| `check-in`  | Confirm non-trivial plans and edits first. |
| `deep-pair` | Approve step by step.                      |

Always pause for irreversible external actions, money, and destructive
deletes. A stricter level in a child page overrides a looser parent
level. Read [Involvement](involvement.md).

## Communication in four tiers

Route every agent message by one question: does it need your answer?
See [Communication](communication.md) for the full contract.

| Tier        | Behavior                                               |
| ----------- | ------------------------------------------------------ |
| 0 Silent    | History only. No chat bubble.                          |
| 1 Chat      | Plain prose on Main.                                   |
| 2 Needs you | A question, approval, or secret in the Attention Dock. |
| 3 Urgent    | Tier 2 plus a push notification.                       |

## What Pitchfork is not

Pitchfork has no global task pool and no standalone Inbox tab. The
composer queue only holds follow-up messages for the current owner.
Use Projects and Pages for human tracking. Use the Attention Dock
for items that need a decision, approval, secret, or acknowledgment.
