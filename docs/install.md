# Install

Pick one install path. All paths give you the same workspace: the `fk`
command, the background daemon, and the terminal client. The daemon
starts on first run and keeps your conversation, history, and rules.

## Install on macOS with Homebrew

Homebrew is the simplest path on macOS. It installs `fk`, the daemon,
and the terminal client.

```sh
brew install patleeman/pitchfork/pitchfork
```

Homebrew also installs Node if you do not have it. After install, open a
new terminal and run:

```sh
fk --help
```

## Download the macOS Desktop app

Download the direct macOS `.dmg` from `https://pitchfork.work/download/macos`
(or from the latest GitHub Release). Open the disk image and drag
`Pitchfork.app` to Applications.

## Agent-assisted install

Coding agents can read `https://pitchfork.work/llms.txt` for copy-paste
install, setup, and verification commands.

## Install on macOS or Linux with the script

**Prerequisite:** Node.js `>= 24` must be on your `PATH` (for example
`brew install node@24` on macOS, or `fnm` / `nvm` on Linux).

The script installs to `$HOME/.local` by default. It downloads a
release, checks its hash, places the commands on your path, and runs
`fk setup --auto`.

```sh
curl -fsSL https://github.com/patleeman/pitchfork/releases/latest/download/install.sh | sh
```

Install a pinned version:

```sh
curl -fsSL https://github.com/patleeman/pitchfork/releases/latest/download/install.sh | sh -s -- --version v0.1.0
```

Preview the plan without downloading:

```sh
curl -fsSL https://github.com/patleeman/pitchfork/releases/latest/download/install.sh | sh -s -- --dry-run
```

Skip the terminal client and install only the command-line tools:

```sh
curl -fsSL https://github.com/patleeman/pitchfork/releases/latest/download/install.sh | sh -s -- --skip-tui
```

Skip automatic harness setup (`fk setup --auto`):

```sh
curl -fsSL https://github.com/patleeman/pitchfork/releases/latest/download/install.sh | sh -s -- --no-setup
```

Use another install folder:

```sh
curl -fsSL https://github.com/patleeman/pitchfork/releases/latest/download/install.sh | sh -s -- --prefix "$HOME/.local"
```

After install, add `$HOME/.local/bin` to your `PATH` if the shell does
not find `fk`. Then run:

```sh
fk --help
```

## Build from source

Use this path if you want to change Pitchfork itself.

```sh
git clone https://github.com/patleeman/pitchfork.git
cd pitchfork
pnpm install
pnpm build
```

Then run the checks from the root:

```sh
pnpm lint
pnpm format:check
pnpm typecheck
pnpm build
pnpm test
```

See [Operations](operations.md) for how the daemon runs and
[Architecture](architecture.md) for how the parts fit together.

## Choose a client

Install gives you the daemon and the terminal client. Pick a view:

- [Desktop](desktop.md): The macOS app. Best for Main, Workers, and
  the Attention Dock.
- [CLI and TUI](cli-and-tui.md): Terminal commands and the full-screen
  client.
- [Mobile](mobile.md): iPhone access to the same workspace (public beta:
  `https://pitchfork.work/testflight`).

You can use more than one. They all show the same workspace.

## Finish first run

The installer runs `fk setup --auto` after installing Pitchfork. That
command checks which supported coding harnesses you already have
installed (Claude Code, Codex, Antigravity, OpenCode, Pi, and built-in
ACP agents such as Gemini CLI, Cursor Agent, Grok Build, GitHub Copilot
CLI, Goose, Qwen Code, Kimi Code, Mistral Vibe, omp, and Hermes Agent)
and sets `defaultProvider` in `settings.json` automatically. Native
harnesses rank ahead of ACP agents. It checks only for binary and
config presence. It never reads or prints token values.

Re-run setup at any time:

```sh
fk setup            # detect harnesses and set defaultProvider if unset
fk setup --dry-run  # preview without writing settings.json
fk setup --force    # replace an existing defaultProvider
fk setup --json     # print machine-readable detection output
```

Open Pitchfork and send a first message on Main. Guided onboarding runs
conversationally through Main's `hydration.extend` hook (scanning your
harnesses and repos, confirming defaults, suggesting a starter task, and
setting involvement) once a working coding harness is available.

If no coding harness is installed yet, Pitchfork returns a clear setup
error instead of starting a broken turn:

1. Install Claude Code, Codex, or OpenCode (or another supported CLI).
2. Run `fk setup` to detect the new harness and set `defaultProvider`.
3. Send your message again.

## Check the install

Run these commands:

```sh
fk --help
fk daemon status
```

If `fk daemon status` reports `stopped`, start the daemon and check again:

```sh
fk daemon start
fk daemon status
```

See [Troubleshooting](troubleshooting.md) for the next steps.

## Next steps

- Read [Concepts](concepts.md) to see how work flows.
- Read [Fork and merge](fork-and-merge.md) to start your first
  background Worker.
- Read [FAQ](faq.md) for short answers.
