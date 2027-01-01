# Pitchfork Mobile (iOS)

Native SwiftUI iOS 18+ companion app for `fkd` — built with zero third-party packages using `XcodeGen`.

## Prerequisites

- macOS with Xcode 16+ / 27.3
- [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`)

## Generate & Run (Simulator)

```bash
cd apps/mobile
xcodegen generate
open PitchforkMobile.xcodeproj
```

Or run unit tests from the command line:

```bash
cd apps/mobile
xcodegen generate
xcrun simctl list devices available
xcodebuild test -scheme PitchforkMobile -destination 'platform=iOS Simulator,name=<Simulator Name>'
```

## Demo Mode

On first launch without a daemon URL, tap **Try Demo** to explore Main chat, Smart Queue triage badges, Status Topic groups, Pages, Designs & Whiteboards, Wiki, Ledger, and Settings immediately.

You can also pass `-demo` (or `--demo`) as a launch argument in the Xcode scheme.

## Device Signing (Generic Config)

This repository keeps signing identifiers generic (`com.example.pitchfork`). To sign for a physical device:

```bash
cp Local.xcconfig.example Local.xcconfig
```

Then set your own `DEVELOPMENT_TEAM` and `PRODUCT_BUNDLE_IDENTIFIER` inside the untracked `Local.xcconfig`.

## APNs Push Notifications

`fkd` supports direct HTTP/2 APNs delivery via `fk notify apns-add` in the `push-notifications` extension. Grant notification permission in **Library → Settings → Push Notifications (APNs)**; if your daemon does not yet expose `POST /api/v1/push/devices`, Settings displays a copy-ready `fk notify apns-add` command with your device token.
