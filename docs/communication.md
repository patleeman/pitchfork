# Communication

Route every agent message by one question: does it need your answer
or acknowledgment? The Attention Queue keeps open items visible until
you act. Routine updates stay in prose or history.

## Four tiers

```mermaid
flowchart LR
  A[Agent or daemon event] --> B{Needs your answer?}
  B -- No, internal --> T0[Tier 0: Silent, history only]
  B -- No, FYI --> T1[Tier 1: Chat, plain prose]
  B -- Yes, question or gate --> T2[Tier 2: Attention Dock]
  T2 -- urgent --> T3[Tier 3: Dock + push]
```

| Tier        | Contract                                                 |
| ----------- | -------------------------------------------------------- |
| 0 Silent    | History only. No chat bubble.                            |
| 1 Chat      | Plain prose on Main.                                     |
| 2 Needs you | A question, approval, or secret in the Attention Dock.   |
| 3 Urgent    | Tier 2 plus a push notification, respecting quiet hours. |

## Who uses what

| Caller                     | Routine                              | Question or notice                        | Blocker or secret                           |
| -------------------------- | ------------------------------------ | ----------------------------------------- | ------------------------------------------- |
| Main                       | Silent on intermediate wakeups.      | End a reply with a question.              | Approval, secret, or notice in the Dock.    |
| Monologue                  | Stay silent. Write notes.            | Quiet handoff to Main.                    | Notice or decision, urgent when needed.     |
| Supervisors and extensions | Report to the parent. Stay off Main. | Open an item in the Dock.                 | Approval or secret.                         |
| Leaf Workers               | Report to the parent.                | List open questions in the final summary. | Report the blocker. The parent promotes it. |

Workers cannot open Dock items directly. A post-turn check catches
replies that forgot to ask and judges urgency.

## Operational alerts

Background operational alerts do not post raw errors straight to your
Attention Dock. Instead, Pitchfork routes them through Main first so
Main can inspect, steer, or fix the issue quietly:

- Worker circuit breakers, failed reconciler workers, and hop/budget caps
- Failed or timed-out automations (when `notify_on_error` is enabled) and `[ESCALATE]` markers
- Tripped extension hook circuit breakers
- Daily and per-thread token budget warnings

Each alert key uses cooldown spacing and a bounded retry cap (default:
2 attempts per hour, 5-minute spacing, persisted across restarts) so
Main cannot spin forever. Main replies silently if it fixes the issue.
A plain-English `notice` card lands in the Attention Dock only when:

- Main is unavailable (shutting down is ignored; auto-wake off, provider missing, or Main crashed)
- Main's recovery wakeup turn fails
- The retry cap is exhausted without resolving the alert

Genuine human-required gates (`approval`, `secret`, `decision`, and
explicit `ask_human` calls) always go straight to the Attention Dock.

## Attention Dock

Desktop, Mobile, and the terminal client all show the same Attention
Dock above the composer:

- The dock hides when zero items are open.
- At rest it shows one highest-priority item with `1 of N` cycling.
- Four kinds exist: `decision`, `approval`, `secret`, and `notice`.
- **Discuss tether:** Click **Discuss** to attach a reference to the
  composer. Sending a tethered reply resolves `decision` and `notice`
  items. It keeps `approval` and `secret` gates open until you act.
- **Masked secret entry:** `secret` items show a masked field. The
  value never enters chat history or logs.

Act on an item with one tap: answer, approve, deny, acknowledge, or
save a secret. Items stay open until you act. A restart does not
approve a pending request.

## Composer queue only

Pitchfork has no global task pool. The composer queue holds
follow-up messages for the current owner only. Send now, or queue
while a turn runs. Track human workstreams with
[Projects and pages](projects-and-pages.md).

## Visual cards

Attach at most one compact visual card per reply unless you ask for a
full comparison gallery. Pack frames into one card with tabbed chips,
or show a before and after side by side.

## Directives

Agents use short markers to control routing. You rarely type them.
They work behind the scenes:

- A question marker opens a decision in the Attention Dock, up to
  four options.
- A silent marker keeps the event in history and hides the chat
  bubble.
- A next marker tells Main what to do next.

Read [Composer](composer.md) for what you type, and
[Notifications](notifications.md) for push rules.
