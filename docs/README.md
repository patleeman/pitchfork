# Pitchfork

One Agent. The only one you need.

Pitchfork is an extensible meta-harness that simplifies working with
agents. It owns your main conversation across projects, providers, and
session resets. You talk to one agent, and it forks parallel Workers so
your chat stays open instead of stalling behind one request, checks
their results, and merges finished work back in.

Automatic project tagging keeps ongoing work organized so you never have
to manage your own projects or tabs. Providers, tools, views, hooks, and
skills all plug into one extension system on top of the harnesses you
already trust: Claude Code, Codex, Antigravity, Pi, OpenCode, ACP
agents, and local models. Switch the engine. Keep the conversation,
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

- One main conversation. It spans projects, providers, and session resets.
- Automatic project tagging. Never organize or manage your own projects or tabs.
- Fork-and-merge parallel Workers. Chat stays open instead of stalling behind one request.
- A supervisor checks work before it lands. Workers cannot land their own work.
- Built-in Pages and design tools. Write docs and edit designs right beside chat.
- Rich inline chat via directives. Show visualizations, interactive HTML embeds, visuals, and diffs right in the thread.
- An inherited Wiki. Rules you state once carry across every harness underneath.
- Delegated Projects and Background Monologue (opt-in). Starts disabled on fresh installs; once enabled, mark a Project as `delegated` so the background monologue agent proactively maintains it, handles housekeeping, keeps your Wiki sharp, and takes care of things you ask it to watch or do.
- Extensible architecture. Customize Pitchfork with extensions, skills, custom tools, hooks, views, and providers.
- One place for decisions. Questions, approvals, and secrets wait in the Attention Dock until you act.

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
