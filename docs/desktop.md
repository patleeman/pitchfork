# Pitchfork Desktop

Desktop is a Tauri/macOS shell over `fkd`. It uses React and TypeScript.
It shows the same Main, Ledger, and Workers as every other client.

## Five-concept shell

The left rail stays sparse: Main, Library, Wiki, a divider, curated
Projects, then a footer. Project clicks filter Main and mark quiet
updates read. The header strip shows state, delegated work, and the goal.

Assistant replies render unboxed. Consecutive operational rows collapse
into one Activity Drawer above the composer. It hides at rest and shows
a short live preview while work runs. Blocking approvals never collapse
into the drawer.

## Workbench tabs

Press `+` for a New Tab page: search, URL bar, quick create, and recent
items. No dropdown. Tab kinds live in `apps/desktop/src/lib/app/state.ts`:

| Tab      | Live file         | What it shows                                |
| -------- | ----------------- | -------------------------------------------- |
| New Tab  | `NewTabPage.tsx`  | Search, quick create, recent items.          |
| Library  | `LibraryTab.tsx`  | Pages, Designs, and files.                   |
| Page     | `PageTab.tsx`     | Markdown pages, Mermaid, inline source edit. |
| Design   | `DesignTab.tsx`   | Design embeds and whiteboards.               |
| Wiki     | `WikiTab.tsx`     | Tree Wiki pages.                             |
| File     | `FileTab.tsx`     | Repo files.                                  |
| Browser  | `BrowserTab.tsx`  | Sandboxed web views.                         |
| Settings | `SettingsTab.tsx` | Settings, providers, notifications.          |
| Thread   | `ThreadTab.tsx`   | A Branch or Worker.                          |

`Cmd+F` opens a docked find bar in Page, Wiki, and File tabs. It finds
in the open document only. It does not change saved collapse state.

## Attention Dock

> **Rolling out.** Today's build shows decision trays and the inbox
> drawer. The v0.1 target puts one Attention Dock above the composer.

The dock hides at zero open items. At rest it shows the highest-priority
item with `1 of N` and cycling arrows. Actions depend on kind:
decisions offer option pills and Discuss; approvals offer Approve and
Deny; secrets use a masked field. Discuss tethers a reference pill to
the composer without clearing the card. See
[Communication](communication.md).

## Notifications

Desktop uses native macOS notifications for urgent items. The v0.1
target merges quiet hours, cooldown, and push into one Notifications
section in Settings. Until then, check the current Settings tab before
you change alert behavior.

## Hot-reloadable bundles

Desktop loads a hot-reloadable bundle from `fkd` through
`POST /api/v1/desktop-bundle/publish`. The daemon verifies SHA-256
hashes before a bundle replaces the running one. Reloading keeps
dictation, attachments, and drafts. State stays on `fkd`.

## Verify visuals

Run the Desktop gates from `apps/desktop`:

```sh
pnpm lint:ui
pnpm typecheck
pnpm exec vitest run --no-file-parallelism
pnpm build
pnpm qa:visual --mode stress
```

Check dark and light themes. A typecheck alone does not prove a screen.
