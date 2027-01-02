# Automations

Automations run work on a schedule. A script automation runs code.
An agent automation wakes an agent. Both write results back to
Pitchfork, and both can stay quiet when nothing needs you.

## Create an automation

An automation has a name, a schedule, and a mode. The schedule is a
cron expression, a one-time run, or manual only. The mode is script
or agent.

```sh
fk automations list
fk automations run <name>
```

Use `automation_create` from an agent when a task should repeat.
Script automations receive `PITCHFORK_MCP_URL`, a short-lived scoped
`PITCHFORK_MCP_TOKEN`, `PITCHFORK_STATE_FILE`, and `PITCHFORK_SOCKET`
(when a Unix socket is active) in their environment. Scripts call
`fk mcp call` to trigger agents or read state. Agent automations wake
an agent directly.

## Wake tiers

When an automation fires, it wakes you at one of three tiers:

- `silent`: no wake. The result lands quietly.
- `batched`: wake in a batch with other quiet updates.
- `urgent`: wake now, with a push.

The default tier is `batched`. Manual runs are `urgent`. Pick the
tier by how much the result matters. A nightly report is `batched`.
A failed backup check is `urgent`.

## Delivery modes

Delivery controls where a completed run appears: attention, chat, or
silent. Silent delivery writes no visible message. Use silent
delivery for runs that only need a record. Use attention for runs
that may need a decision.

## The [PASS] landing

An agent automation that finishes cleanly can auto-land. The run
writes `[PASS]` and lands without a human step. A failed or timed-out
run does not land. When `notify_on_error` is enabled, it routes an
operational alert through Main first (with bounded retries and a
plain-English Attention Dock fallback if Main is down or retries run
out). Agent runs that emit `[ESCALATE]` follow the same Main-first
routing instead of blocking on a raw prompt. This keeps routine passes
quiet while real failures still surface cleanly.

## Schedule a one-time message

`schedule_message` sends a prompt later. Use it for reminders and
timeout-to-proceed work. It supports ISO timestamps and offsets
like `+15m` and `+2h`. On Main it defaults to internal: no visible
chat bubble, and silent replies stay silent. Set
`cancel_on_human_reply=true` to cancel the message if you reply
first. The setting survives restarts.

## Drafts

`drafts_save` stores a draft prompt for later. A draft is not a
scheduled message. It waits until you send it. Use drafts for
half-written ideas you want to finish later.

## Rules

- Set the wake tier before you create the automation.
- Keep script tokens scoped. Never store a token in a script file.
- Test an automation manually before relying on its schedule.
- Check run history before changing a schedule.

See [Composer](composer.md) for the send-next queue, which handles
messages you write yourself. See [Monologue](monologue.md) for
background work Pitchfork runs on its own.
