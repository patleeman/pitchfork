# Communication

Agents must ask when you have to answer. Route every message by one
question: does it need your acknowledgment?

> **Rolling out.** The four-tier contract below is the v0.1 target.
> Today, `fk inbox` and the `Ctrl+A` drawer are live. The v0.1
> migration adds `::ask`, `::silent`, one `attention_items` queue,
> and the Attention Dock. Read the "Today" column before you rely on
> a feature.

## Four tiers

```mermaid
flowchart LR
  A[Agent or daemon event] --> B{Needs your answer?}
  B -- No, internal --> T0[Tier 0: Silent, Ledger only]
  B -- No, FYI --> T1[Tier 1: Chat, plain prose]
  B -- Yes, chat question --> T2[Tier 2: Needs you]
  B -- Yes, gate or secret --> T2
  T2 -- urgent --> T3[Tier 3: Urgent, plus push]
```

| Tier        | Today                                       | v0.1 target                                                                 |
| ----------- | ------------------------------------------- | --------------------------------------------------------------------------- |
| 0 Silent    | `<silent/>` fallback in background replies. | `::silent` or `::silent{reason="..."}`. Ledger only.                        |
| 1 Chat      | Plain prose on Main.                        | Plain prose, optional `::next{btw="..."}`, at most one `::visual` card.     |
| 2 Needs you | `ask_human`, `inbox_*` tools, inbox drawer. | `::ask{...}` in Main chat, eager `ask_human` for gates, one Attention Dock. |
| 3 Urgent    | Push notifications.                         | Tier 2 plus one merged push layer with quiet hours and cooldown.            |

## Who uses what

| Caller                     | Routine                            | Question                                  | Blocker or secret                           |
| -------------------------- | ---------------------------------- | ----------------------------------------- | ------------------------------------------- |
| Main                       | Silent on wakeups; prose for FYIs. | End reply with `::ask{...}` (target).     | `ask_human` approval, secret, or urgent.    |
| Monologue                  | Stay silent; write notes.          | `ask_human` decision or notice (target).  | `ask_human` notice with `urgent: true`.     |
| Supervisors and extensions | Stay off Main; report to parent.   | `ask_human` decision or notice.           | `ask_human` approval or secret.             |
| Leaf Workers               | Report to parent.                  | List open questions in the final summary. | Report the blocker; the parent promotes it. |

A post-turn backstop (target, ~94 ms) catches plain-prose questions
that omit `::ask`. It writes to the same queue. Nothing slips through
because the model forgot a tool call.

## Attention Dock

The dock sits above the composer. It hides at zero open items. At
rest it shows one item with `1 of N` and cycling arrows. Jump to the
anchor message from the dock. Discuss tethers a reference pill to the
composer without clearing the card.

Actions by kind:

- Decision: option pills, Discuss, and Got it when non-blocking.
- Notice: optional CTA, Discuss, Got it.
- Approval: Approve and Deny, Discuss. Discuss keeps the gate open.
- Secret: masked field and Save secret. The value never enters chat.

The inline anchor card shows status in scrollback. When the dock holds
the item, the anchor shows a link instead of duplicate buttons. A
resolved item collapses to one audit line.

## Push

The v0.1 target merges alerts, push, quiet hours, and cooldown into
one layer. Urgent items break through quiet hours; non-urgent items
wait. Today, check the current Settings tab before you change alert
behavior.

## Visual cards

At most one `::visual` card per reply (target). Multi-view frames use
tabbed chips inside one card. Before/after diffs render side by side,
never as a draggable split-curtain slider.
