# Pitchfork Mobile

Mobile is a native SwiftUI iOS app in `apps/mobile/`. It uses zero
third-party packages and builds with XcodeGen. It talks to `fkd` over
HTTP and WebSocket.

## Posture ergonomics

The app supports folded and unfolded postures. On a folded device
around 466 by 678 points, iOS reserves trailing safe area for the
hardware cluster and rail. Do not double-pad the trailing safe area.
Keep rail controls below the reserved zone and a small gutter beside
the rail.

Unfolded postures split Main and Workbench into two panes. The dock
stays above the composer in the Main pane only. Primary buttons stay
at least 44 by 44 points. See [Desktop](desktop.md) for the shared
Workbench model.

## Pairing

Scan a QR code front and center on onboarding and in the host sheet.
Use `fk pair` on the daemon host to print the code:

```sh
fk pair
```

Pairing uses a private network such as Tailscale or a local network.
Use `pitchfork://pair` deep links as an alternative. Do not pair
arbitrary-loads settings with local-networking settings; iOS blocks
private HTTP when both are set.

## Demo mode

First launch without a daemon URL offers **Try Demo**. It loads neutral
demo data for Main, Pages, Designs, Wiki, Ledger, and Settings. Pass
`-demo` or `--demo` as a launch argument in the Xcode scheme.

## Contributor build

```sh
cd apps/mobile
xcodegen generate
open PitchforkMobile.xcodeproj
```

Run unit tests with any available simulator. Pick a simulator first:

```sh
xcrun simctl list devices available
xcodegen generate
xcodebuild test -scheme PitchforkMobile -destination 'platform=iOS Simulator,name=<Simulator Name>'
```

Signing stays generic in this repo. Copy the example config and set
your own team and bundle identifier in the untracked local file:

```sh
cp Local.xcconfig.example Local.xcconfig
```

## Push notifications

`fkd` supports direct APNs delivery through the `push-notifications`
extension. Grant permission in **Library → Settings → Push
Notifications**. If the daemon does not yet expose the device endpoint,
Settings shows a copy-ready `fk notify apns-add` command with your
device token. The v0.1 target merges push, quiet hours, and cooldown
into one layer. See [Communication](communication.md).

## Verify

```sh
xcodegen generate
xcodebuild test -scheme PitchforkMobile -destination 'platform=iOS Simulator,name=<Simulator Name>'
apps/mobile/scripts/visual-qa.sh
```

Check folded and two-pane postures in dark and light themes.
