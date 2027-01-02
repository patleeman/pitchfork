# Pitchfork Desktop

Desktop is a Tauri/macOS shell over `fkd`, built with React, TypeScript,
and Tailwind CSS v4. It shares the same Main, Ledger, and Workers as
the Terminal UI (`fk`) and Mobile. Use it when you want a mouse-first client with
Workbench tabs, a command palette, and full theme control. Use
[`cli-and-tui.md`](cli-and-tui.md) when a terminal is faster, and
[`mobile.md`](mobile.md) when you are away from the desk.

## Five-concept shell

The left rail stays sparse: **Main**, **Library**, **Wiki**, a divider,
**Projects**, and a footer with the host indicator. Clicking a Project
filters Main and clears its quiet-update dot. The inline header strip
shows state, delegated work, and the goal.

Assistant replies render unboxed. Consecutive operational rows collapse
into one borderless Activity Drawer above the composer. Blocking
approvals and decisions never collapse into the drawer.

## Keyboard shortcuts

Verified against `apps/desktop/src/App.tsx`. The handler listens for
`Cmd` or `Ctrl` plus a key, and ignores repeats. A second `keydown`
handler covers middle-click (auxclick) entity pills.

| Shortcut               | Action                                            |
| ---------------------- | ------------------------------------------------- |
| `Cmd/Ctrl+K`           | Toggle the Command Palette (`CommandPalette.tsx`) |
| `Cmd/Ctrl+F`           | Open find for the active surface (see Find below) |
| `Cmd/Ctrl+B`           | Toggle the Bench (Workbench side panel)           |
| `Cmd/Ctrl+Shift+B`     | Fork a Branch                                     |
| `Cmd/Ctrl+\`           | Swap the Bench side (left / right)                |
| `Cmd/Ctrl+Shift+Enter` | Toggle the Bench to full view                     |
| `Cmd/Ctrl+,`           | Open Settings                                     |
| `Cmd/Ctrl+T`           | Open a New Tab page                               |
| `Cmd/Ctrl+W`           | Close the active tab                              |
| `Cmd/Ctrl+Shift+S`     | Switch the main surface to Library                |
| `Cmd/Ctrl+Shift+W`     | Switch the main surface to Wiki                   |
| `Cmd/Ctrl+Shift+I`     | Switch the main surface to Main                   |
| `Cmd/Ctrl+Shift+L`     | Toggle Chat / Ledger                              |
| `Cmd/Ctrl+Shift+T`     | Show the Ledger view                              |
| `Cmd/Ctrl+.`           | Interrupt the current turn                        |

Middle-clicking an entity pill (thread, page, design, or topic) opens
that artifact directly.

## Workbench tabs

Press `Cmd/Ctrl+T` (or `+`) for a New Tab page with search, URL bar,
quick create, and recent items (no dropdown). All 11 tab kinds come
from `apps/desktop/src/lib/app/state.ts`:

| Tab             | Kind value  | What it shows                                |
| --------------- | ----------- | -------------------------------------------- |
| New Tab         | `newtab`    | Search, quick create, recent items.          |
| Library         | `library`   | Pages, Designs, and files.                   |
| Page            | `page`      | Markdown pages, Mermaid, inline source edit. |
| Design          | `design`    | Design embeds and whiteboards.               |
| Wiki            | `wiki`      | Tree Wiki pages.                             |
| File            | `file`      | Repo files.                                  |
| Browser         | `browser`   | Sandboxed web views.                         |
| Settings        | `settings`  | Providers, Extensions, Connection, alerts.   |
| Thread          | `thread`    | A Branch or Worker.                          |
| Extension View  | `ext_view`  | Tier-A declarative extension JSON views.     |
| Extension Panel | `ext_panel` | Tier-B sandboxed HTML extension panels.      |

The Bench can sit on the left or right, docked or full. `Cmd/Ctrl+\`
swaps sides; `Cmd/Ctrl+Shift+Enter` toggles full view.

## Find

`Cmd/Ctrl+F` opens a docked find bar (`DocumentFindBar.tsx`) in Page,
Wiki, and File tabs, and a chat find when the main surface is in Chat.
It searches the open document only and never mutates saved collapse
state.

## Attention Dock

`AttentionDock.tsx` renders above the composer and hides at zero open
items. At rest it shows the highest-priority item with `1 of N` cycling:

- **Decision:** option pills, **Discuss**, and **Got it**.
- **Notice:** optional action, **Discuss**, and **Got it**.
- **Approval:** **Approve**, **Deny**, and **Discuss** (keeps gate open).
- **Secret:** masked field posting directly to
  `/api/v1/attention/:id/secret`.

**Discuss** attaches a `Discussing:` tether pill to the composer. See
[`communication.md`](communication.md). For push alerts on other
devices, see [`notifications.md`](notifications.md).

## Multi-server switcher and Settings → Connection

Click the host indicator in the left-rail footer to open
`ServerSwitcherPopover` and switch between saved `fkd` servers or open
**Settings → Connection**.

Each server stores its own URL-bound isolated token (stored in the
native macOS Keychain via Tauri's `keyring` module when running in the
desktop app). Editing a server's URL clears the draft token so a secret
never leaks to another host. **Settings → Connection** also hosts the
mobile QR pairing card (`PairMobileCard.tsx`).

## Settings → Extensions and UI slots

**Settings → Extensions** lists built-ins and installed external
extensions, shows capability escalation warnings (`409 Conflict`), and
lets you approve, enable, disable, reload, or open Tier-A views
(`ext_view`) and Tier-B sandboxed panels (`ext_panel`). See
[`extensions.md`](extensions.md) for the CSP contract.

## Themes

`apps/desktop/src/lib/prefs.ts` defines five solid themes and nine
scene themes:

| Group | IDs                                                                                                                      |
| ----- | ------------------------------------------------------------------------------------------------------------------------ |
| Solid | `mineral`, `mist`, `cobalt`, `spruce`, `alabaster`                                                                       |
| Scene | `miami-1985`, `event-horizon`, `grid`, `kyoto-garden`, `forest`, `aurora-fjord`, `tonights-sky`, `data-city`, `deep-sea` |

`ThemePicker.tsx` and `ThemePopover.tsx` switch them; `mineral` is the
default. Appearance preferences (`mode`, `intensity`, `glass`, `motion`)
live in the same file. Check both `Mineral` (dark) and `Mist` (light)
when you verify a visual change.

## Demo and embed modes

- Append `?demo=1` (or run offline demo mode) to load realistic demo
  data with no running daemon.
- Append `?embed=1&theme=mineral` (or `mist`) for the embeddable mode
  used by the live preview. Theme switches arrive via `postMessage`
  without reloading the iframe. Embed theme IDs are
  `mineral`, `mist`, `cobalt`, `spruce`, and `alabaster`
  (`apps/desktop/src/lib/embed.ts`).

## Hot-reloadable bundles

Desktop loads a hot-reloadable bundle from `fkd` through
`POST /api/v1/desktop-bundle/publish`. The daemon verifies SHA-256
hashes before replacing the running bundle. Reloading preserves drafts,
dictation, and attachments. State stays on `fkd`.

## Verify visuals

Run the Desktop gates from `apps/desktop` (verified in
`apps/desktop/package.json`):

```sh
pnpm lint:ui
pnpm typecheck
pnpm exec vitest run --no-file-parallelism
pnpm build
pnpm qa:visual --mode stress
```

`pnpm check` runs `lint:ui`, `typecheck`, and `test` together. Check
both `Mineral` (dark) and `Mist` (light) themes. See
[`operations.md`](operations.md) for remote access and
[`troubleshooting.md`](troubleshooting.md) when a gate fails.
