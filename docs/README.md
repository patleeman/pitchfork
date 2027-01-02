# Pitchfork

One Agent. The only one you need.

Pitchfork keeps one continuous conversation on Main. You talk to one agent.
That agent sends background work to autonomous Workers, checks their results,
and brings finished work back to you. You stay free to keep talking while
work runs.

Pitchfork runs real provider harnesses underneath. This is the
Meta-Harness idea: one workspace drives Claude Code, Codex, Antigravity,
Pi, OpenCode, and ACP providers. Switch the engine. Keep the conversation,
history, and rules.

## Quickstart

1. Install Pitchfork. Pick one path in [Install](install.md), or run the installer directly:

   ```sh
   curl -fsSL https://github.com/patleeman/pitchfork/releases/latest/download/install.sh | sh
   ```
2. Open Pitchfork and finish guided onboarding. It finds your providers
   and repos, then offers one safe first task.
3. Ask for real work. Say what you want done. Pitchfork splits the work,
   runs it in the background, and reports back. Read
   [Concepts](concepts.md) to see how Main, Branches, and Workers fit
   together.

## What you get

- One Main conversation. No per-project reset. Your history stays with you.
- Background Workers. They do scoped work and report back. Main stays free.
- A supervisor checks work before it lands. Workers cannot land their own
  work.
- A Tree Wiki. Rules live with the project and pass down to Workers.
- One place for decisions. Questions, approvals, and secrets wait in the
  Attention Dock until you act.

See [FAQ](faq.md) if you want a short comparison with other tools.

## Documentation

### Getting started

- [Install](install.md): Install on macOS or Linux, pick a client, and
  finish first-run setup.
- [FAQ](faq.md): Short answers and an honest comparison with other tools.

### Everyday workflow

- [Concepts](concepts.md): Main, Branches, Workers, Projects, and the
  Tree Wiki in plain English.
- [Fork and merge](fork-and-merge.md): Start side chats and background
  work, steer it, and land checked work.
- [Communication](communication.md): How agents ask, report, and wait
  for your decision.
- [Projects and pages](projects-and-pages.md): Group work and keep notes
  that outlast a chat.
- [Composer](composer.md): Write, queue, and send messages while a turn
  runs.
- [Verification](verification.md): How work gets checked before it lands.

### Knowledge & autonomy

- [Wiki and Monologue](wiki-and-monologue.md): Rules that travel with
  work, plus background sweeps.
- [Skills](skills.md): Reusable instructions your agent can load on demand.
- [Monologue](monologue.md): Background review that keeps notes and
  surfaces only what needs you.
- [Automations](automations.md): Recurring jobs and one-shot wakeups.
- [Involvement](involvement.md): Set how much you want to approve, step
  by step or hands-off.

### Providers

- [Providers](providers.md): Pick a harness, set a default, and route
  work between engines.
- [Providers: Claude Code](providers-claude-code.md): Use Claude Code
  as a harness in Pitchfork.
- [Providers: Codex](providers-codex.md): Use Codex as a harness in
  Pitchfork.
- [Providers: Antigravity](providers-antigravity.md): Use Antigravity
  as a harness in Pitchfork.
- [Providers: Pi](providers-pi.md): Use Pi as a harness in Pitchfork.
- [Providers: OpenCode](providers-opencode.md): Use OpenCode as a
  harness in Pitchfork.
- [Providers: ACP](providers-acp.md): Connect other agents through the
  Agent Client Protocol.

### Clients & remote

- [Desktop](desktop.md): The macOS app for Main, Workers, and the
  Attention Dock.
- [CLI and TUI](cli-and-tui.md): Terminal commands and the full-screen
  client.
- [Mobile](mobile.md): iPhone access to the same workspace.
- [Remote hosts](remote-hosts.md): Run work on another machine and keep
  one workspace.
- [Notifications](notifications.md): Get pinged only when a decision
  needs you.

### Extensions & integrations

- [Extensions](extensions.md): Add tools and panels without forking
  Pitchfork.
- [MCP and tools](mcp-and-tools.md): Connect external tools and use
  built-in agent tools.
- [Built-in extensions](builtin-extensions.md): What ships on by default.
- [Secrets and guardrails](secrets-and-guardrails.md): Store keys safely
  and set hard limits.

### Operations & reference

- [Operations](operations.md): Run, back up, restore, and recover the
  workspace.
- [CLI reference](cli-reference.md): Every command and flag.
- [Configuration](configuration.md): Settings, files, and profiles.
- [Usage and limits](usage-and-limits.md): Costs, quotas, and fair use.
- [Troubleshooting](troubleshooting.md): Fix common problems step by step.
- [Architecture](architecture.md): How Pitchfork works under the hood.
  Start here for internals.

## Verify a claim

Check a command on its page, then run it. Run the repository checks
from the root:

```sh
pnpm lint
pnpm format:check
pnpm typecheck
node scripts/check-repo.mjs
node scripts/check-ratchets.mjs
pnpm build
pnpm test
```
