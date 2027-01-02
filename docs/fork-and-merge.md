# Fork and merge

Forking starts a side chat or background work. Merging lands checked
work back into your project. This page covers both.

## Start a side chat

A Branch is a side conversation. You steer it directly. Use a Branch
when a thought splits off Main but you want to keep both going.

Say what you want in plain English. Pitchfork opens the Branch and
keeps Main open. Use `/back` to return to Main. The Branch stays open
and waits for you.

## Start a Worker

A Worker is autonomous. It takes a scoped task, runs it in the
background, and reports back. Main stays free while it runs.

Ask for real work in plain English. Pitchfork splits the task, starts
Workers, and tells you what it started. You can keep talking on Main or
step away—you do not need to check in. Urgent completions alert you
automatically, and routine progress arrives as quiet updates.

Workers run in their own copy of the project. Two Workers editing the
same project do not step on each other.

## Steer a Worker

Use `thread_steer` through the agent, or talk to the Worker directly.
Steer when you want a change of direction:

- "Commit what you have, then continue."
- "Rebase onto the latest version."
- "Stop. This direction is wrong."

Steering keeps the Worker and its work. It does not restart the task.

## Check work before it lands

A supervisor checks Worker results before landing. The check has three
levels:

1. Automated checks. Compiler, tests, lint, and formatting run first.
2. A quick spot-check. A fast model checks low-risk changes.
3. An independent review. A reviewer audits risky diffs, public
   contracts, and schemas.

Workers and reviewers cannot land their own work. Only the owning
supervisor lands it. Read [Verification](verification.md).

## Land work

Landing merges a Worker's checked work into your project. Pick a mode:

- `ff-only`: Land only when the work fits cleanly on top. Fast and
  safe. Use this when nothing changed underneath.
- `squash`: Combine the Worker's commits into one clean commit. Use
  this when you want one tidy entry.
- `none`: Archive the patch without touching your project. Use this
  when you want to look first.

If the work is dirty or diverged, landing stops. Steer the Worker to
commit or rebase, then land again. A failed landing leaves your
project clean. The Worker's work stays safe.

## Discard work

Use `thread_discard` to drop a Worker or Branch. Discarding removes
the side work and keeps Main and the project as they were. Use it
when a direction is wrong and you want a clean slate.

## What to do next

- Read [Concepts](concepts.md) for the roles behind the workflow.
- Read [Communication](communication.md) for how results come back.
- Read [Verification](verification.md) for the full check ladder.
