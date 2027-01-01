# Contributing

Thanks for helping improve Pitchfork. Keep changes small, focused, and easy to review.

## Prerequisites

| Area                    | Need                                                             |
| ----------------------- | ---------------------------------------------------------------- |
| Core and Desktop        | Node.js 24 or newer and pnpm 12.26.0                             |
| Rex (`apps/rex/`)       | Rust stable toolchain with `rustfmt` and `clippy`                |
| Mobile (`apps/mobile/`) | macOS, Xcode 16 or newer, and XcodeGen (`brew install xcodegen`) |

Install dependencies from the repo root. Desktop is its own pnpm workspace with its own lockfile, so install it separately too:

```sh
pnpm install --frozen-lockfile
pnpm --dir apps/desktop install --frozen-lockfile
```

## Local dev loop

```sh
pnpm build        # Build the core packages
pnpm fk           # Start Pitchfork in demo or live mode
pnpm --dir apps/desktop dev    # Desktop web preview
```

For the Rex terminal client, build it first:

```sh
cargo build --release --manifest-path apps/rex/Cargo.toml
```

For Mobile, generate the Xcode project, then open it:

```sh
cd apps/mobile
xcodegen generate
open PitchforkMobile.xcodeproj
```

## Tests and checks

Run the full check at the repo root:

```sh
pnpm build
pnpm check
```

`pnpm check` runs lint, format check, typecheck, portability checks, ratchet checks, and tests.

Check each client on its own:

| Area    | Commands                                                                                                                                                                 |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Desktop | `pnpm --dir apps/desktop lint:ui`, `pnpm --dir apps/desktop typecheck`, `pnpm --dir apps/desktop build`, `pnpm --dir apps/desktop exec vitest run --no-file-parallelism` |
| Rex     | `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace` (run in `apps/rex/`)                                     |
| Mobile  | `xcodegen generate`, then `xcodebuild test -scheme PitchforkMobile` with an iPhone Simulator destination (run in `apps/mobile/`)                                         |

Desktop tests that mount real DOM use headless Chrome. GitHub's `ubuntu-latest` runner preinstalls `/usr/bin/google-chrome`, which the suites discover automatically. Do not `apt install chromium` on Ubuntu 24.04: that installs a Snap stub, not a browser. Locally, install Chrome or Chromium, or set `CHROME_BIN` to its path. Without a browser, those tests skip.

## Portability rule

Keep every committed file generic and portable. Do not add personal hostnames, IPs, home paths, bundle or team IDs, secrets, or private repo names.

Check this before you open a pull request:

```sh
node scripts/check-repo.mjs
```

This command must exit 0. CI also runs `node scripts/check-ratchets.mjs` to keep repo size ratchets from growing.

## Pull requests

- Keep one mechanism per concept. Remove superseded code, flags, or docs in the same change.
- Add or update tests for behavior changes. Run the checks above for every area you touch.
- For UI changes, attach dark and light screenshots of the changed surface. Use a lived-in state, not an empty demo.
- Write a short summary: what changed, why, and how you verified it.
- Keep `CONTRIBUTING.md`, `README.md`, and docs in Simple English: one idea per sentence, active verbs, no filler.
