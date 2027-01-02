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

## Install on macOS or Linux with the script

The script installs to `$HOME/.local` by default. It downloads a
release, checks its hash, and places the commands on your path.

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
- [Mobile](mobile.md): iPhone access to the same workspace.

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

Open Pitchfork. Guided onboarding walks you through six steps:

1. Welcome. It explains Main, Branches, and Workers in one screen.
2. Scan. It finds your installed providers and workspace repos. The
   scan is read-only and does not read secret values.
3. Confirm. You confirm the providers and repos it found.
4. Pick a first task. It offers one safe task, such as scanning a repo
   or summarizing a workspace.
5. Set your involvement. It asks how much you want to approve.
6. Go. Onboarding clears itself. You can say skip at any point.

Onboarding is resumable. Close the app and reopen it. It picks up at
the same step.

## Check the install

Run these commands:

```sh
fk --help
fk daemon status
```

If `fk daemon status` fails, start the daemon and try again. See
[Troubleshooting](troubleshooting.md) for the next steps.

## Next steps

- Read [Concepts](concepts.md) to see how work flows.
- Read [Fork and merge](fork-and-merge.md) to start your first
  background Worker.
- Read [FAQ](faq.md) for short answers.
