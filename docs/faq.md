# FAQ

Short answers. Each answer names where to read more.

## What is Pitchfork?

Pitchfork is one workspace for one continuous conversation. You talk to
one agent on Main. That agent sends background work to Workers, checks
the results, and brings finished work back. Read
[Concepts](concepts.md).

## What is a Meta-Harness?

Pitchfork does not replace the agent harness. It runs real harnesses
underneath: Claude Code, Codex, Antigravity, Pi, OpenCode, and ACP
providers. You keep one conversation and switch the engine. Read
[Providers](providers.md).

## How is this different from Claude Code or Codex?

Claude Code and Codex are harnesses. Both support parallel subagents
inside a session. Pitchfork sits above them as a Meta-Harness: it keeps
one always-ready Main conversation across projects, coordinates work
across multiple providers, and lands checked changes through a
structured fork-and-merge workflow. You can run Claude Code or Codex
underneath Pitchfork. Read
[Providers: Claude Code](providers-claude-code.md) and
[Providers: Codex](providers-codex.md).

## How is this different from T3 Code?

T3 Code gives you separate sessions. You manage each one yourself.
Pitchfork keeps one Main conversation and delegates background work to
Workers that report back. You steer the result. Read
[Fork and merge](fork-and-merge.md).

## How is this different from Hermes?

Hermes replaces the harness. It puts its own agent in place of the
harness you use. Pitchfork does the opposite. It keeps the harness you
chose and adds a workspace above it. Read
[Providers](providers.md).

## How is this different from a Grok bot?

A Grok bot queues single-chat turns while it is busy. One chat waits
for the next turn. Pitchfork sends background work to Workers while
Main stays free. You keep talking. Read
[Communication](communication.md).

## Can I use more than one tool at once?

Yes. Install Pitchfork, then pick a harness in
[Providers](providers.md). Other tools can stay installed. Pitchfork
only drives the harnesses you enable.

## Does Pitchfork keep my history?

Yes. History stays in the workspace and is never rewritten. A restart
does not approve a pending request. Read
[Operations](operations.md) and [Architecture](architecture.md).

## Who decides when work lands?

A supervisor checks work before it lands. Workers and reviewers cannot
land their own work. Read [Verification](verification.md) and
[Fork and merge](fork-and-merge.md).

## What waits for me?

Questions, approvals, and secrets wait in the Attention Dock. Routine
updates stay in chat or history. Read
[Communication](communication.md).

## Where do I start?

Install first. Then finish guided onboarding. Then ask for one real
task. Read [Install](install.md) and [Concepts](concepts.md).

## Comparison

| Question                              | Pitchfork          | Claude Code        | Codex              | T3 Code             | Hermes               | Grok bot                |
| ------------------------------------- | ------------------ | ------------------ | ------------------ | ------------------- | -------------------- | ----------------------- |
| One continuous Main conversation      | Yes                | One session        | One session        | Separate sessions   | Agent-led            | Single chat             |
| Background work while Main stays free | Yes (fork & merge) | Parallel subagents | Parallel subagents | Sessions you manage | Depends on agent     | Queues turns while busy |
| Harness you choose stays underneath   | Yes, Meta-Harness  | It is the harness  | It is the harness  | Separate sessions   | Replaces the harness | Single chat             |
| Supervisor checks work before landing | Yes                | You check          | You check          | You check           | Agent decides        | Agent decides           |
| One place for decisions               | Attention Dock     | In chat            | In chat            | In each session     | In chat              | In chat                 |

This table compares the core model of each tool. It does not rank
quality. Pick the model that fits how you work.
