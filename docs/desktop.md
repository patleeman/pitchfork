# Pitchfork Desktop

Desktop is a Tauri/macOS shell over `fkd` built with React, TypeScript,
and Tailwind CSS v4. It shares the same Main, Ledger, and Workers as
`fk-rex` and Mobile.

## Five-concept shell

The left rail stays sparse: **Main**, **Library**, **Wiki**, a divider,
curated **Projects**, and a footer with the host indicator. Clicking a
Project filters Main and clears its quiet-update dot. The inline header
strip shows state, delegated work, and the goal.

Assistant replies render unboxed. Consecutive operational rows collapse
into one borderless Activity Drawer above the composer. Blocking
approvals and decisions never collapse into the drawer.

Desktop ships Orbit **Mineral** (dark) and **Mist** (light) themes
alongside glass theme presets (`aurora-fjord`, `kyoto-garden`).

## Workbench tabs

Press `+` for a New Tab page with search, URL bar, quick create, and
recent items (no dropdown). Tab kinds in
`apps/desktop/src/lib/app/state.ts`:

| Tab             | File                    | What it shows                                |
| --------------- | ----------------------- | -------------------------------------------- |
| New Tab         | `NewTabPage.tsx`        | Search, quick create, recent items.          |
| Library         | `LibraryTab.tsx`        | Pages, Designs, and files.                   |
| Page            | `PageTab.tsx`           | Markdown pages, Mermaid, inline source edit. |
| Design          | `DesignTab.tsx`         | Design embeds and whiteboards.               |
| Wiki            | `WikiTab.tsx`           | Tree Wiki pages.                             |
| File            | `FileTab.tsx`           | Repo files.                                  |
| Browser         | `BrowserTab.tsx`        | Sandboxed web views.                         |
| Settings        | `SettingsTab.tsx`       | Providers, Extensions, Connection, alerts.   |
| Thread          | `ThreadTab.tsx`         | A Branch or Worker.                          |
| Extension View  | `ExtensionViewTab.tsx`  | Tier-A declarative extension JSON views.     |
| Extension Panel | `ExtensionPanelTab.tsx` | Tier-B sandboxed HTML extension panels.      |

`Cmd+F` opens a docked find bar in Page, Wiki, and File tabs. It
searches the open document only and never mutates saved collapse state.

## Attention Dock

`AttentionDock.tsx` renders above the composer and hides at zero open
items. At rest it shows the highest-priority item with `1 of N` cycling:

- **Decision:** option pills, **Discuss**, and **Got it**.
- **Notice:** optional action, **Discuss**, and **Got it**.
- **Approval:** **Approve**, **Deny**, and **Discuss** (keeps gate open).
- **Secret:** masked field posting directly to `/api/v1/attention/:id/secret`.

**Discuss** attaches a `Discussing:` tether pill to the composer. See
[Communication](communication.md).

## Multi-server switcher and Settings → Connection

Click the host indicator in the left-rail footer to open
`ServerSwitcherPopover` and switch between saved `fkd` servers or open
**Settings → Connection**.

Each server stores its own URL-bound isolated token (stored in the
native macOS Keychain via Tauri's `keyring` module when running in the
desktop app). Editing a server's URL clears the draft token so a secret
never leaks to another host. **Settings → Connection** also hosts the
mobile QR pairing card.

## Settings → Extensions and UI slots

**Settings → Extensions** lists built-ins and installed external
extensions, shows capability escalation warnings (`409 Conflict`), and
lets you approve, enable, disable, reload, or open Tier-A views
(`ExtensionViewTab`) and Tier-B sandboxed panels (`ExtensionPanelTab`).
See [Extensions](extensions.md) for the `DOMParser`-enforced CSP
contract.

## Demo and embed modes

- Append `?demo=1` (or run offline demo mode) to load realistic demo
  data with no running daemon.
- Append `?embed=1&theme=mineral` (or `mist`) for the embeddable mode
  used by the live preview on `pitchfork.work`. Theme switches arrive
  via `postMessage` without reloading the iframe.

## Hot-reloadable bundles

Desktop loads a hot-reloadable bundle from `fkd` through
`POST /api/v1/desktop-bundle/publish`. The daemon verifies SHA-256
hashes before replacing the running bundle. Reloading preserves drafts,
dictation, and attachments. State stays on `fkd`.

## Verify visuals

Run the Desktop gates from `apps/desktop`:

```sh
pnpm lint:ui
pnpm typecheck
pnpm exec vitest run --no-file-parallelism
pnpm build
pnpm qa:visual --mode stress
```

Check both `Mineral` (dark) and `Mist` (light) themes.
