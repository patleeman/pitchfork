# Composer

The composer is where you write to Main, a Branch, or a Worker. It
supports voice, queueing, and follow-ups. It does not run background
work by itself.

## Write and send

Type a message and send it. Main answers in the same conversation.
Use a Branch for a side discussion. Use `/back` to return to Main and
keep the Branch open. See [Communication](communication.md) for
routing and inline directives.

## Send-next queue

The composer has a send-next queue. Add a message to the queue when
you want it sent after the current turn ends. The queue is per owner:
Main has one queue, and each thread has its own. Queued messages keep
their order. You can hold, reorder, or remove a message before it
sends.

Auto-advance sends the next unheld message when Main or a Worker
becomes idle. Turn it off when you want to approve each message first.

This queue is the only queue in Pitchfork. There is no global task
pool. A queued message is a chat message that waits. It is not a
background job, and it does not assign work to a Worker by itself.

To delegate work, ask Main to fork a Worker. The Worker runs in its
own worktree and reports back. See [Verification](verification.md) for
how results get checked before they land.

## Voice input

Dictation turns speech into composer text. The daemon sends audio to
a transcription endpoint set with `PITCHFORK_TRANSCRIBE_URL`. The
endpoint must match the OpenAI-compatible transcription format. If no
endpoint is set, voice input reports that transcription is not
configured. Audio is capped at 25 MB per request, and at most four
transcriptions run at once.

Agents can also place audio in a reply with an `::audio{...}`
directive. The directive carries a stored audio blob, an optional
title, and an optional transcript. Clients render it as audio, not
plain text.

## Follow-ups

Use `::next{...}` for a follow-up Main should take next. The directive
can ask for a decision, a next step, or a note for later. `::silent`
keeps a routine reply quiet. See [Communication](communication.md)
for the full directive set.

## Composer rules

- Queue messages when you want order, not when you want delegation.
- Hold a message when you need to check it first.
- Use voice input when hands-free entry fits, and check the text
  before sending.
- Keep one idea per message. Split a large request into queued
  follow-ups.
