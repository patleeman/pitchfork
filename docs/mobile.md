# Pitchfork Mobile

Mobile is a zero-dependency native SwiftUI iOS app in `apps/mobile/`.
It builds with XcodeGen and talks to `fkd` over HTTP and WebSocket.
Join the public beta on [TestFlight](https://pitchfork.work/testflight)
or read the [Privacy Policy](https://pitchfork.work/privacy/).
Use it to approve, discuss, and steer work from anywhere. Pairing is
the one setup step; everything else mirrors Desktop and the Terminal UI (`fk`).

## Posture ergonomics

The app supports folded and unfolded postures on foldable devices
(around 466×678 points folded). iOS reserves trailing safe area for the
hardware cluster and rail. Do not double-pad the trailing safe area.
Keep rail controls below the reserved cluster zone with a small gutter
beside the rail.

Unfolded postures split Main and Workbench into two panes with swap and
fork-point sync. Primary buttons stay at least 44×44 points. Check
folded and two-pane postures in dark and light themes.

## Attention Dock and Discuss tether

`AttentionDockView.swift` sits above the composer in the Main pane and
hides at zero open items. It supports all four kinds (`decision`,
`approval`, `secret`, and `notice`):

- **Discuss** attaches a `Discussing:` tether pill to the composer.
  Sending a tethered reply resolves `decision` and `notice` items,
  keeping `approval` and `secret` gates open. Switching projects clears
  the tether.
- **Masked secret entry** renders a `SecureField` keyed by stable
  `item.id`. Switching servers or disconnecting purges every in-memory
  secret draft immediately.

See [`communication.md`](communication.md) for the shared queue contract
and [`notifications.md`](notifications.md) for push delivery.

## Wiki: recursive nested folder tree

`apps/mobile/Sources/Core/WikiTreeBuilder.swift` builds a recursive
nested folder/file tree matching Desktop
(`apps/desktop/src/lib/wiki-tree.ts`). Folders nest to any depth;
expansion state keys on the canonical folder path (for example
`/domains/design`), not on display labels.

| Node type | What it is                                                                                                                       | On tap                                                      |
| --------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Folder    | A directory such as `/domains/design`, backed by an overview page (`index.md` or an absorbed sibling `<folder>.md`) when present | Expands or collapses; opens its overview page if one exists |
| File      | A single Wiki page with its canonical path                                                                                       | Opens the page                                              |

Each node carries a `searchText` haystack (path, name, title, and
summary) for search, and folders report a `descendantCount` of openable
descendant pages, excluding the folder's own overview page. The tree
flattens into visible rows with a depth value for indentation, and
top-level sections preserve the exact builder ordering. A folder
without an overview page still expands; it simply has no `pagePath`.

## Multi-server profiles

`AppSettings.swift` persists `SavedServer` profiles so you can keep
multiple local or remote `fkd` hosts and switch with one tap. Each
server's Bearer token is isolated in the iOS Keychain via
`KeychainStore.swift`. Switching servers purges in-memory secret drafts
(see above). For server URLs and tokens on the daemon side, see
[`remote-hosts.md`](remote-hosts.md).

## Pairing and ATS hardening

**Scan QR Code** sits front and center on onboarding and in the host
connection sheet. Run `fk pair` on the daemon host to print the code:

```sh
fk pair
```

The app also handles `pitchfork://pair?url=...&name=...&token=...`
deep links through `.onOpenURL` (`PitchforkMobileApp.swift`).
`fk pair` discovers candidates in order: a configured URL, then
Tailscale, then LAN, then loopback. Each candidate carries a transport
label and a `recommended` flag. Scan the recommended candidate first;
use another only when the first cannot reach your phone. See
[`remote-hosts.md`](remote-hosts.md) for transports and
[`install.md`](install.md) for first setup.

In `apps/mobile/project.yml`, App Transport Security enables
`NSAllowsLocalNetworking: true` and an explicit `NSExceptionDomains`
entry for `ts.net` (`NSIncludesSubdomains: true`,
`NSExceptionAllowsInsecureHTTPLoads: true`). Do not combine
`NSAllowsLocalNetworking` with `NSAllowsArbitraryLoads`, or iOS blocks
private HTTP requests.

## Demo mode

First launch without a daemon URL offers **Try Demo**. It loads neutral
demo data for Main, Pages, Designs, Wiki, Ledger, and Settings. Pass
`-demo` or `--demo` as a launch argument in Xcode. Demo data never
contacts a daemon.

## Contributor build

```sh
cd apps/mobile
xcodegen generate
open PitchforkMobile.xcodeproj
```

Run unit tests on an available simulator:

```sh
xcrun simctl list devices available
xcodegen generate
xcodebuild test -scheme PitchforkMobile -destination 'platform=iOS Simulator,name=<Simulator Name>'
```

Signing stays generic in this repository. Copy
`Local.xcconfig.example` to the untracked `Local.xcconfig` and set your
own team and bundle identifier there. Never commit a real bundle or
team ID.

### TestFlight distribution

`apps/mobile/scripts/testflight.sh` archives, signs, and uploads a
build. Pass `--distribute` to wait for Apple processing (`VALID`) and
attach the build to an external beta group via
`apps/mobile/scripts/testflight-distribute.mjs` (default group:
`Public Beta`):

```sh
TESTFLIGHT_ENV=~/.config/pitchfork/testflight.env \
  apps/mobile/scripts/testflight.sh --distribute --submit-review
```

Optional flags: `--external-group <name>`, `--ensure-group`,
`--submit-review`, and `--timeout-minutes <N>`. Run
`node apps/mobile/scripts/testflight-distribute.mjs --help` for the
standalone helper and `--dry-run` validation mode.

## Push notifications

`fkd` delivers APNs pushes through the `push-notifications` extension.
Grant permission in **Library → Settings → Push Notifications**. See
[`notifications.md`](notifications.md) for channels, quiet hours, and
cooldowns.

## Verify

```sh
xcodegen generate
xcodebuild test -scheme PitchforkMobile -destination 'platform=iOS Simulator,name=<Simulator Name>'
apps/mobile/scripts/visual-qa.sh
```

Check folded and two-pane postures in dark and light themes. See
[`troubleshooting.md`](troubleshooting.md) when a build or pairing step
fails.
