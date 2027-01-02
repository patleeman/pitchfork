# Usage and limits

Control how much work runs at once, how tokens are counted, and how
failures retry. All five controls below are built-in extensions.
They store settings in `settings.json`. See
[Configuration](configuration.md) for precedence and
[Operations](operations.md) for daemon commands.

## Token usage and budgets

The `usage` extension counts input, output, and cached tokens per
provider, model, and day. It prevents double-counting when a provider
reports cumulative totals and per-turn totals.

Check totals and budgets in the usage view. The settings are:

- `dailyTokenBudget`: daily cap across all providers. `0` means
  unlimited.
- `threadTokenBudget`: cap per thread. `0` means unlimited.
- `warnPercent`: warning level in the Unified Inbox. Default `80`.
- `hardStop`: stop automated and reconciler runs when a cap is hit.
  Default `true`. Set `false` to warn only.
- `autoDailyTokenBudget`: daily cap for automated runs. Default
  `250000`.
- `autoThreadTokenBudget`: per-thread cap for automated runs. Default
  `100000`.
- `maxAutoHops`: maximum consecutive automated dispatch hops before
  stopping. Default `4`.

When a cap is hit, automated work stops first. Manual work continues
unless you also set a daily or per-thread cap that covers it. Raise
a cap only after you check the usage view and confirm the extra work
is needed.

## Account pools

The `account-pool` extension pools provider accounts and rotates to
the next healthy account when one hits a rate limit. Credential values
stay hidden in lists. Add accounts with `KEY=VALUE` pairs, not in
chat or in a file you share.

```sh
fk accounts list
fk accounts add <id> <provider> KEY=VALUE [--priority N]
fk accounts remove <id>
fk accounts reset <id>
```

`reset` clears a cooldown and the last error for that account. Use
it after a quota window passes, or when you know the account is
healthy again. Lower priority numbers are tried first. Remove an
account before you rotate its key, then add it again with the new
value. See [Providers](providers.md) for provider setup.

## Provider retries

The `provider-retry` extension retries a turn after a transient
failure or a rate-limit window. Defaults: enabled, `3` attempts total
(including the first try), `1500` ms first delay, and a `60000` ms
cap. The delay grows between attempts.

```sh
fk retries status
fk retries enable
fk retries disable
fk retries set --max N --base-ms N --max-ms N
```

It retries rate limits and transient errors (5xx, overload, network
reset) by default. It does not retry quota errors that wait longer
than five minutes, such as daily, weekly, or billing limits. For
those, use an account pool or wait for the reset window.

Check `fk retries status` for the recent retry history. If retries
repeat the same error, fix the cause first. Do not raise `max`
until you confirm the error is transient.

In `settings.json`, per-extension overrides live under
`extensions.<id>.*` (for example `retryRateLimits`, `retryTransient`,
`globalLimit`, `perHostLimit`, `perProviderLimit`, and `perModelLimits`).

## Concurrency limits

The `concurrency-limit` extension caps how many Workers run at once.
Each cap is `0` for unlimited. Defaults are all unlimited.

```sh
fk concurrency status
fk concurrency set --global N --host N --provider N --model pattern=N --clear-models
```

Set `--global` for the total, `--host` per host, and `--provider`
per provider. Use `--model pattern=N` for model globs, for example
`local/*=4`. Extra turns wait in a queue with the reason shown. The
status view lists queued turns and their reasons.

Start with a global cap when many Workers pile up. Then add a
per-model cap only for models that are slow or rate-limited. Raise
a cap after you check that the host and provider stay healthy.

## Keep awake

The `keep-awake` extension keeps the host awake while turns run.
It uses `systemd-inhibit` on Linux and `caffeinate` on macOS. It is
off by default.

```sh
fk keep-awake status
fk keep-awake enable
fk keep-awake disable
```

Enable it on a host that sleeps during long runs. Disable it when
you want the host to sleep again. If the host still sleeps, check
that the setting is on and that no other power tool overrides it.
