# Pitchfork Mobile

Mobile is a zero-dependency native SwiftUI iOS app in `apps/mobile/`.
It builds with XcodeGen and talks to `fkd` over HTTP and WebSocket.

## Posture ergonomics

The app supports folded and unfolded postures on foldable devices
(around 466×678 points folded). iOS reserves trailing safe area for the
hardware cluster and rail. Do not double-pad the trailing safe area.
Keep rail controls below the reserved cluster zone with a small gutter
beside the rail.

Unfolded postures split Main and Workbench into two panes with swap and
fork-point sync. Primary buttons stay at least 44×44 points.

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

See [Communication](communication.md) for the shared queue contract.

## Multi-server profiles

`AppSettings.swift` persists `SavedServer` profiles so you can keep
multiple local or remote `fkd` hosts and switch with one tap. Each
server's Bearer token is isolated in the iOS Keychain via
`KeychainStore.swift`.

## Pairing and ATS hardening

**Scan QR Code** sits front and center on onboarding and in the host
connection sheet. Run `fk pair` on the daemon host to print the code:

```sh
fk pair
```

The app also handles `pitchfork://pair?url=...&name=...&token=...` deep
links through `.onOpenURL`.

In `apps/mobile/project.yml`, App Transport Security enables
`NSAllowsLocalNetworking: true` and an explicit `NSExceptionDomains`
entry for `ts.net` (`NSIncludesSubdomains: true`,
`NSExceptionAllowsInsecureHTTPLoads: true`). Do not combine
`NSAllowsLocalNetworking` with `NSAllowsArbitraryLoads`, or iOS blocks
private HTTP requests.

## Demo mode

First launch without a daemon URL offers **Try Demo**. It loads neutral
demo data for Main, Pages, Designs, Wiki, Ledger, and Settings. Pass
`-demo` or `--demo` as a launch argument in Xcode.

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
own team and bundle identifier there.

## Push notifications

`fkd` delivers APNs pushes through the `push-notifications` extension.
Grant permission in **Library → Settings → Push Notifications**.

## Verify

```sh
xcodegen generate
xcodebuild test -scheme PitchforkMobile -destination 'platform=iOS Simulator,name=<Simulator Name>'
apps/mobile/scripts/visual-qa.sh
```

Check folded and two-pane postures in dark and light themes.
