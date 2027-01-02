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

## Download the Desktop app (macOS or Linux)

- **macOS Apple Silicon (`.dmg`):** Download from `https://pitchfork.work/download/macos`
  (or from the latest GitHub Release). Open the disk image and drag
  `Pitchfork.app` to Applications. Intel Macs can use the CLI and
  `fk-rex` binaries via Homebrew or `install.sh`.
- **Linux `x86_64` (`.AppImage` / `.deb`):** Prebuilt `.AppImage` and
  `.deb` bundles ship starting with the next tagged release via
  `.github/workflows/release.yml`. Until then, `https://pitchfork.work/download/linux`
  redirects to the latest GitHub Release page.
  - `.AppImage`: `chmod +x Pitchfork-v*-linux-x86_64.AppImage && ./Pitchfork-v*-linux-x86_64.AppImage`
    (if FUSE is unavailable, add `--appimage-extract-and-run`).
  - `.deb`: `sudo apt install ./Pitchfork-v*-linux-x86_64.deb`.

## Agent-assisted install

Coding agents can read `https://pitchfork.work/llms.txt` for copy-paste
install, setup, and verification commands.

## Install on macOS or Linux with the script

Supported platforms: macOS (`arm64`, `x86_64`) and Linux (`x86_64`, `arm64` for CLI and `fk-rex`). Desktop bundles are published for macOS `arm64` and Linux `x86_64` only.

If Node.js `>= 24` is already on your `PATH`, the script uses it. If Node
is missing or older than 24, the script automatically downloads an
official Node 24 LTS tarball into `~/.local/share/pitchfork/node`
(verified against Node's official `SHASUMS256.txt`) and configures the
installed `fk`, `fkd`, and `fk-runner` wrappers to fall back to it.

The script installs to `$HOME/.local` by default. It downloads a
release, checks its SHA-256 hash, places the commands on your path, runs
`fk setup --auto`, and starts `fkd` on interactive installs.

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

Useful flags:

| Flag                | Effect                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------ |
| `--version VERSION` | Release tag to install (default: `latest`)                                                       |
| `--prefix DIR`      | Install root (default: `$HOME/.local`)                                                           |
| `--dry-run`         | Print the install plan and exit without downloading                                              |
| `--skip-tui`        | Install only `fk`/`fkd`/`fk-runner`, skip `fk-rex`                                               |
| `--no-setup`        | Skip automatic `fk setup --auto` harness detection                                               |
| `--no-node-install` | Fail instead of installing managed Node 24 LTS if missing or `< 24`                              |
| `--start`           | Start `fkd` and verify `fk daemon status` after install                                          |
| `--no-start`        | Do not start `fkd` after install (even in an interactive terminal)                               |
| `--install-desktop` | Download the matching Desktop bundle (`.dmg` on macOS `arm64`, `.AppImage` on Linux `x86_64`)    |
| `--yes`, `-y`       | Run non-interactively (`PITCHFORK_YES=1`; never prompt or auto-start unless `--start` is passed) |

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

- [Desktop](desktop.md): The macOS and Linux desktop app. Best for Main,
  Workers, and the Attention Dock.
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

If no coding harness is installed yet, the installer prints install
commands for Claude Code, Codex, and OpenCode, and Pitchfork returns a
clear setup error instead of starting a broken turn:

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

## macOS code signing and notarization

Pitchfork Desktop enables macOS hardened runtime with minimal
entitlements in `apps/desktop/src-tauri/Entitlements.plist`
(`com.apple.security.device.audio-input` for optional voice dictation).
No personal Team IDs or certificates are checked into the repo.

### Sign and notarize locally on macOS (5-minute setup)

1. Confirm your **Developer ID Application** certificate is in Keychain:

   ```sh
   security find-identity -v -p codesigning
   ```
2. Export notarization credentials (recommended: App Store Connect API
   Key from **Users and Access → Integrations → Team Keys**):

   ```sh
   export APPLE_API_KEY="YOUR_KEY_ID"
   export APPLE_API_ISSUER="YOUR_ISSUER_UUID"
   export APPLE_API_KEY_PATH="$HOME/.private_keys/AuthKey_${APPLE_API_KEY}.p8"
   ```

   Or use an Apple ID with an app-specific password:

   ```sh
   export APPLE_ID="you@example.com"
   export APPLE_PASSWORD="app-specific-password"
   export APPLE_TEAM_ID="YOUR_TEAM_ID"
   ```
3. Build, sign, notarize, verify, and staple the DMG:

   ```sh
   sh scripts/sign-macos-release.sh --output dist/Pitchfork.dmg
   ```

   Pass `--skip-notarize` to sign without submitting to Apple.

### Sign and notarize in GitHub Actions

Add these repository secrets in **Settings → Secrets and variables → Actions**:

- Signing (required together):
  - `APPLE_CERTIFICATE`: base64-encoded Developer ID Application `.p12`
  - `APPLE_CERTIFICATE_PASSWORD`: password for the `.p12`
  - `APPLE_SIGNING_IDENTITY`: exact identity string (`Developer ID Application: ... (TEAMID)`)
- Notarization — **Option A (App Store Connect API Key, recommended)**:
  - `APPLE_API_KEY`: Key ID
  - `APPLE_API_ISSUER`: Issuer UUID
  - `APPLE_API_KEY_P8`: raw or base64-encoded `.p8` private key contents
- Notarization — **Option B (Apple ID)**:
  - `APPLE_ID`, `APPLE_PASSWORD` (app-specific), `APPLE_TEAM_ID`

When `APPLE_CERTIFICATE` and `APPLE_SIGNING_IDENTITY` are both unset, the
`release.yml` workflow builds an unsigned DMG cleanly so tagged releases
still succeed.

## Next steps

- Read [Concepts](concepts.md) to see how work flows.
- Read [Fork and merge](fork-and-merge.md) to start your first
  background Worker.
- Read [FAQ](faq.md) for short answers.
