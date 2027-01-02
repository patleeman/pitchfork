# Monologue

Monologue is a quiet background loop. It reads the Ledger and Wiki,
writes short notes, and escalates only what needs you. It starts
disabled on fresh installs.

## Enable it

Monologue ships with `enabled: false`. Turn it on in Settings when
you want periodic background sweeps. Existing installs keep their
current setting. Enabling it does not change Main's behavior.

## How a run works

A run reads recent Ledger events and the Wiki, then writes short
notes to `/monologue/notes.md`. Notes carry open questions and
cooldowns between runs. The standing playbooks live in
`/monologue/roster.md`.

Runs stay silent by default. Routine upkeep replies with a silent
marker and writes to the Ledger. You see a notice only when a run
finds something that needs a decision.

## Two-round cap

Loops run at most two rounds, then stop. The cap prevents a loop
from repeating the same work. If a second round still finds open
items, Monologue stops and records what remains for a later run.

## Cadence and cooldowns

Runs follow a day and night cadence. Day runs are more frequent than
night runs. A cooldown stops repeated pings about the same issue.
Dismissed items stay quiet for a set period. These limits keep
Monologue from flooding you with routine updates.

## Escalation

Monologue escalates in two ways:

- Quiet handoffs to Main use `monologue_escalate_to_main`. At most
  two escalations fire per wake, with cooldown deduplication. Use
  this for safe operations issues Main can handle without
  interrupting you.
- Human-facing decisions and notices use `ask_human` in the
  Attention Dock. Urgent items push to your device.

Monologue does not use `ask_human` for routine work. Routine work
stays silent.

## What Monologue is not

Monologue is not a chat. It does not answer questions in Main. It
maintains notes and escalates. For active work, delegate a Worker
from Main. See [Composer](composer.md) and
[Verification](verification.md).

See [Wiki and Monologue](wiki-and-monologue.md) for how Monologue
fits the Wiki, and [Automations](automations.md) for scheduled
work you define yourself.
