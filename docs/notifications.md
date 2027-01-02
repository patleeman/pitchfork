# Notifications

Pitchfork raises attention items (decisions, approvals, secrets, and
notices) in the client, and pushes them to your phone or desktop when
you are away. This page covers the push layer. For the in-client
Attention Dock, see [`desktop.md`](desktop.md),
[`cli-and-tui.md`](cli-and-tui.md), and [`mobile.md`](mobile.md).

## How delivery works

The built-in `push-notifications` extension is the single merged push
layer. It dispatches over these channels:

| Channel       | What it is                                                                                                                        |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `apns`        | Direct HTTP/2 APNs (`api.push.apple.com` / `api.sandbox.push.apple.com`) with ES256 provider tokens for native iOS and macOS apps |
| `ntfy`        | Push relay                                                                                                                        |
| `pushover`    | Push relay, token formatted as `<app_token>:<user_key>`                                                                           |
| `webhook`     | JSON webhook                                                                                                                      |
| `command`     | A local command, with `PITCHFORK_ALERT_SEVERITY` in the environment                                                               |
| `freedesktop` | Linux `notify-send`; on macOS or iOS use APNs instead                                                                             |

Delivery is deduplicated per attention item and channel, so one item
does not push twice. Approvals and urgent items break through quiet
hours.

## Attention settings

Core attention behavior lives in `packages/core/src/settings.ts`
(`AttentionSettings`). Defaults:

| Setting               | Default           | Meaning                                    |
| --------------------- | ----------------- | ------------------------------------------ |
| `maxPriority`         | `10`              | Highest priority shown at rest in the Dock |
| `pushGraceMs`         | `30000`           | Grace window before a push fires           |
| `idleDebounceMs`      | `4000`            | Wait after idle before re-presenting       |
| `rePresentCooldownMs` | `900000` (15 min) | Cooldown before the same item returns      |
| `typingGraceMs`       | `8000`            | Grace while the user is typing             |
| `maxBundleSize`       | `5`               | Maximum items bundled into one push        |

Tune these with `fk settings` (see [`cli-reference.md`](cli-reference.md)
and [`configuration.md`](configuration.md)). The Dock itself is not
configurable per item; it always hides at zero open items.

## Quiet hours and cooldown

Each channel can set a quiet window and a cooldown:

| Option                    | Detail                                                            |
| ------------------------- | ----------------------------------------------------------------- |
| `quietStart` / `quietEnd` | 24-hour `HH:MM` window; non-urgent items are suppressed inside it |
| `cooldownSec`             | Per-channel cooldown, default `30` seconds                        |
| `min_severity`            | Lowest severity dispatched (`info`, `warn`, or higher)            |

Set quiet hours for sleep, then rely on the urgent breakthrough for
approvals. A channel with a high `min_severity` will stay quiet for
routine notices.

## APNs setup

APNs keys live in a vault file (`apns-keys.json` under the data
directory), written with `0o600` permissions. Each channel stores its
key config under a `provider:apns` vault key. Register a device token
once per device; the extension stores device tokens in its own SQLite
store (`push_devices`).

On iOS, grant permission in **Library → Settings → Push Notifications**
on the phone, then confirm a test push arrives before relying on it.
On macOS, use the same APNs channel; do not use `freedesktop` there.

## What to expect

- A decision or approval pushes once, then waits for your reply in
  the client. **Discuss** keeps the gate open, as in the Dock.
- A secret request pushes as a notice; the masked field stays in the
  client, never in the push payload.
- If nothing arrives, check in this order: quiet hours, `min_severity`,
  channel enabled, device permission granted, then the daemon logs
  (`fk daemon logs`). See [`troubleshooting.md`](troubleshooting.md).

## Related pages

- [`communication.md`](communication.md) — the shared attention queue
  and Discuss tether.
- [`remote-hosts.md`](remote-hosts.md) — saved servers and pairing.
- [`operations.md`](operations.md) — daemon status and logs.
- [`builtin-extensions.md`](builtin-extensions.md) — where
  `push-notifications` sits among built-ins.
