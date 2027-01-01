# Communication

Route every agent message by one question: does it need your answer or
acknowledgment? The unified Attention Queue keeps open items visible
until you act on them. Routine updates stay in prose or the Ledger.

## Four tiers

```mermaid
flowchart LR
  A[Agent or daemon event] --> B{Needs your answer?}
  B -- No, internal --> T0[Tier 0: Silent, Ledger only]
  B -- No, FYI --> T1[Tier 1: Chat, plain prose]
  B -- Yes, question or gate --> T2[Tier 2: Attention Queue + Dock]
  T2 -- urgent: true --> T3[Tier 3: Dock + OS push]
```

| Tier        | Contract                                                                               |
| ----------- | -------------------------------------------------------------------------------------- |
| 0 Silent    | `::silent` or `::silent{reason="..."}` (legacy `<silent/>` accepted). Ledger only.     |
| 1 Chat      | Plain prose on Main, optional `::next`, and at most one `::visual` card per reply.     |
| 2 Needs you | `::ask{...}` or eager `ask_human` written to `attention_items` and shown in the Dock.  |
| 3 Urgent    | Tier 2 with `urgent: true`. Triggers OS push (APNs or desktop) respecting quiet hours. |

## Who uses what

| Caller                     | Routine                                   | Question or notice                               | Blocker or secret                                             |
| -------------------------- | ----------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------- |
| Main                       | `::silent` on intermediate wakeups.       | End reply with `::ask{...}` (max 4 choices).     | `ask_human` (`approval`, `secret`, `notice`).                 |
| Monologue                  | Stay silent; write `/monologue/notes.md`. | `monologue_escalate_to_main` for quiet handoffs. | `ask_human` (`notice` / `decision`, optional `urgent: true`). |
| Supervisors and extensions | Report to parent; stay off Main.          | `api.attention.create` or `ask_human`.           | `ask_human` (`approval` or `secret`).                         |
| Leaf Workers               | Report to parent.                         | List open questions in the final summary.        | Report the blocker; parent promotes it.                       |

Workers cannot call `ask_human`. A post-turn backstop checks plain
prose replies that forgot `::ask` and evaluates urgency through the
active decision provider.

## Attention Queue and Dock

Every client—Desktop, Mobile, and `fk-rex`—renders the same
Attention Dock above the composer backed by `GET /api/v1/attention` and
live events:

- The dock hides when zero items are open.
- At rest it shows one highest-priority item with `1 of N` cycling.
- Four kinds are supported: `decision`, `approval`, `secret`, and
  `notice`.
- **Discuss tether:** Clicking **Discuss** attaches a `Discussing:`
  reference pill to the composer. Sending a tethered reply resolves
  `decision` and `notice` items. It keeps `approval` and `secret` gates
  open until you explicitly approve, deny, or save the secret.
- **Masked secret entry:** `secret` items render a masked field that
  posts directly to `/api/v1/attention/:id/secret` and stores the value
  in the `0600` vault. The value never enters chat history or logs.

Action endpoints: `POST /api/v1/attention/:id/answer`, `approve`,
`ack`, `action`, and `secret`.

## Composer queue only

Pitchfork has no global task pool. The composer send-next queue holds
follow-up messages for the current owner only (send now or queue while a
turn runs). Track human workstreams with Projects and Pages.

## Visual cards

Attach at most one compact `::visual` card per reply unless you ask
for a full comparison gallery. Pack multiple frames into one card with
tabbed chips (`::visual{blobs="...|..." labels="Dark|Light"}`), or show
side-by-side diffs (`::visual{before="..." after="..."}`). Never use a
draggable split-curtain slider.

## Directives

- `::ask{title="..." options="A|B" topic="..." urgent="false"}` opens a
  decision in the Attention Dock (up to 4 options).
- `::silent` or `::silent{reason="..."}` suppresses the chat bubble and
  keeps the event in the Ledger.
- Legacy `<silent/>` and `<silent>note</silent>` remain accepted for
  backward compatibility.
