# Configuration

Pitchfork reads one settings file, `settings.json`, under your
data directory. It uses JSONC, so comments and trailing commas
are allowed. The file stores non-secret values only. Secrets
stay in environment variables or separate token files. See
[CLI Reference](cli-reference.md) for `fk settings` commands and
[Architecture](architecture.md) for where the data directory
lives.

## Find the settings file

```sh
fk settings path
fk settings show
fk settings validate
```

`fk settings path` prints the exact location. The default data
directory is `$XDG_DATA_HOME/pitchfork`, or
`~/.local/share/pitchfork` when `XDG_DATA_HOME` is unset. The
settings file sits inside that directory. Set `PITCHFORK_DATA_DIR`
to use a different location.

## Precedence

Settings resolve in this order, from strongest to weakest:

1. Explicit CLI flags, such as `--data-dir`, `--host`, or `--port`.
2. Environment variables, such as `PITCHFORK_HOST` or
   `PITCHFORK_PORT`.
3. Values in `<dataDir>/settings.json`.
4. Built-in defaults.

A flag beats an environment variable. An environment variable
beats the file. The file beats the default. Change one value at
a time, then run `fk settings validate` to check the file.

## Top-level keys

Every top-level key is optional. Omit a key to use its default.
Edit a key with `fk settings set <key> <value>` or edit the file
directly.

| Key                     | Meaning                                                                                                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultProvider`       | Agent provider for new threads. Default: auto-detected installed harness (`claude-code`, `codex`, `antigravity`, `opencode`, `pi`, `acp`, or detected `acp-*` presets; fallback `codex`) |
| `defaultModel`          | Model for new threads. Omit for the provider default                                                                                                                                     |
| `defaultReasoningLevel` | Reasoning effort for new threads                                                                                                                                                         |
| `pinnedModels`          | Saved provider and model pairs for quick picking                                                                                                                                         |
| `providers`             | Per-provider settings: `enabled`, `defaultModel`, `baseUrl`, `apiKeyEnv`                                                                                                                 |
| `theme`                 | Client theme: `auto`, `dark`, or `light`                                                                                                                                                 |
| `runtime`               | Thread and wakeup limits. See below                                                                                                                                                      |
| `daemon`                | Daemon bind settings. See below                                                                                                                                                          |
| `attention`             | Inbox presentation limits. See below                                                                                                                                                     |
| `triage`                | Decision routing. See below                                                                                                                                                              |
| `agentReplies`          | Controls optional `::next` context-note instructions in hydrated prompts                                                                                                                 |
| `pact`                  | Policy guardrail mode. See below                                                                                                                                                         |
| `mainConcurrency`       | `fork_and_merge` or `queue` for Main                                                                                                                                                     |
| `sshHosts`              | Remote `fk-runner` hosts. See below                                                                                                                                                      |
| `extensions`            | Per-extension settings, namespaced by extension id                                                                                                                                       |

`$schema` points at the generated JSON schema. Run
`fk settings schema` to print it. Extension settings live under
`extensions.<id>`, and each extension declares its own fields.

## Runtime limits

The `runtime` section caps thread growth and wakeups.

| Key                         | Default  | Meaning                              |
| --------------------------- | -------- | ------------------------------------ |
| `defaultCwd`                | none     | Starting directory for new threads   |
| `defaultPermissionMode`     | `"full"` | Permission mode for new threads      |
| `maxDepth`                  | 6        | Deepest allowed thread nesting       |
| `maxActiveThreads`          | `16`     | Active threads per owner             |
| `maxDescendantsPerTree`     | `32`     | Descendants per tree                 |
| `maxPeerMessagesPerSubtree` | `20`     | Peer messages per subtree            |
| `autoWakeSupervisors`       | `true`   | Wake supervisors on new work         |
| `wakeupDebounceMs`          | `150`    | Delay before waking a supervisor     |
| `hydrationEntryLimit`       | `40`     | Max entries loaded into a new thread |
| `hydrationCharBudget`       | `48000`  | Character budget for thread context  |

## Daemon bind settings

The `daemon` section controls how `fkd` listens. Changes need a
daemon restart.

| Key              | Default     | Meaning                                                                                                                   |
| ---------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| `host`           | `127.0.0.1` | Address `fkd` binds. Loopback only by default                                                                             |
| `port`           | `4790`      | Port for `fkd`. Falls back to an ephemeral port on `EADDRINUSE` during loopback auto-start; set `0` to pick any free port |
| `allowedOrigins` | none        | Browser origins allowed to connect                                                                                        |
| `desktopDistDir` | none        | Path to the desktop app build                                                                                             |

To bind a non-loopback address, also set an API token. Without
a token, `fkd` refuses the bind. Use
`PITCHFORK_UNSAFE_ALLOW_UNAUTHENTICATED_NETWORK=1` only when you
accept the risk, and only on a trusted network. See
[Secrets and Guardrails](secrets-and-guardrails.md).

## Attention settings

The `attention` section shapes the Inbox. Defaults come from
the built-in set, so partial values merge with them.

| Key                   | Default  | Meaning                                                                                                             |
| --------------------- | -------- | ------------------------------------------------------------------------------------------------------------------- |
| `maxPriority`         | `10`     | Highest priority shown in the Inbox                                                                                 |
| `pushGraceMs`         | `30000`  | Wait before pushing a notification                                                                                  |
| `rePresentCooldownMs` | `900000` | Delay before showing the same item again                                                                            |
| `idleDebounceMs`      | `4000`   | Delay before an idle item surfaces                                                                                  |
| `typingGraceMs`       | `8000`   | Grace period while you type                                                                                         |
| `maxBundleSize`       | `5`      | Max items bundled into one notice                                                                                   |
| `awayGapMs`           | none     | Gap that marks you as away (accepted by runtime config; currently omitted from `settings.json` schema sanitization) |

## Triage settings

`triage` routes incoming messages to a fast decision model
before a thread forks. It is off by default.

| Key                | Default                                     | Meaning                                                               |
| ------------------ | ------------------------------------------- | --------------------------------------------------------------------- |
| `enabled`          | `false`                                     | Turn triage on or off                                                 |
| `mode`             | `off`                                       | `off`, `tag_only`, or `auto_fork`                                     |
| `provider`         | `jev`                                       | Decision provider. Also `opencode`, `openrouter`, `openai-compatible` |
| `protocol`         | `systemone`                                 | `systemone` or `chat`                                                 |
| `endpoint`         | `http://127.0.0.1:4000/v1/systemone`        | Decision endpoint                                                     |
| `model`            | `jev-1.14`                                  | Decision model                                                        |
| `fallbackEndpoint` | `http://127.0.0.1:4000/v1/chat/completions` | Fallback endpoint                                                     |
| `fallbackModel`    | `decision`                                  | Fallback model                                                        |
| `apiKeyEnv`        | none                                        | Environment variable holding the API key                              |
| `minConfidence`    | `0.85`                                      | Confidence needed to act                                              |

`tag_only` labels messages without forking. `auto_fork` forks a
thread when confidence passes `minConfidence`. See
[Involvement](involvement.md) for how triage fits the workflow.

## Agent replies, Pact, and Main concurrency

`agentReplies.nextRow` defaults to `true`. It controls whether
Pitchfork includes optional `::next` context-note instructions in
hydrated agent prompts. Set it to `false` to omit those instructions.

`pact` controls the policy guardrail. `mode` is `off`,
`shadow`, or `enforce`. `engine` is `auto`, `blood-pact`, or
`node`. `configDir`, `dbPath`, `stateDir`, `modulePath`, and
`binaryPath` point at the Pact install. Leave them empty to use
the auto-detected setup. See
[Secrets and Guardrails](secrets-and-guardrails.md).

`mainConcurrency` is `fork_and_merge` by default. It forks work
in parallel and merges it back. `queue` runs Main tasks one at
a time. See [Fork and Merge](fork-and-merge.md).

## SSH hosts

`sshHosts` lists remote `fk-runner` hosts. Each entry maps a
name to an SSH target, an optional runner binary path, and the
providers allowed there.

```jsonc
{
  "sshHosts": {
    "builder": {
      "sshTarget": "<host>",
      "providers": ["pi", "codex"]
    }
  }
}
```

Replace `<host>` with a real SSH target. See
[Remote Hosts](remote-hosts.md).

## Environment variables

Environment variables override the file. Use them for values
that change per machine or per run. Only the user-facing ones
below are documented. Other `PITCHFORK_*` names set internal
behavior for tests and builds.

| Variable                                         | Meaning                                      |
| ------------------------------------------------ | -------------------------------------------- |
| `PITCHFORK_DATA_DIR`                             | Data directory for `fkd` and `settings.json` |
| `PITCHFORK_HOST`                                 | Bind address for `fkd`                       |
| `PITCHFORK_PORT`                                 | Port for `fkd`                               |
| `PITCHFORK_URL`                                  | Daemon URL for clients                       |
| `PITCHFORK_SOCKET`                               | Unix socket path for clients                 |
| `PITCHFORK_API_TOKEN`                            | Bearer token for the daemon                  |
| `PITCHFORK_API_TOKEN_FILE`                       | File holding the bearer token                |
| `PITCHFORK_ALLOWED_ORIGINS`                      | Comma-separated allowed browser origins      |
| `PITCHFORK_UNSAFE_ALLOW_UNAUTHENTICATED_NETWORK` | Allow a non-loopback bind without a token    |
| `PITCHFORK_DEFAULT_PROVIDER`                     | Provider for new threads                     |
| `PITCHFORK_DEFAULT_MODEL`                        | Model for new threads                        |
| `PITCHFORK_DEFAULT_CWD`                          | Starting directory for new threads           |
| `PITCHFORK_DESKTOP_DIST_DIR`                     | Path to the desktop app build                |
| `PITCHFORK_MCP_PUBLIC_URL`                       | Public URL for the MCP endpoint              |
| `PITCHFORK_SERVERS_FILE`                         | Path to `servers.json`                       |
| `PITCHFORK_REX_BIN`                              | Path to the `fk-rex` binary                  |
| `PACT_BIN`                                       | Path to the `blood-pact` binary              |
| `PACT_STATE_DIR`                                 | Pact state directory                         |
| `PACT_MODULE_PATH`                               | Path to the Pact Node module                 |

Note: `PITCHFORK_PACT_MODE`, `PITCHFORK_PACT_BIN`,
`PITCHFORK_PACT_CONFIG_DIR`, and `PITCHFORK_PACT_STATE_DIR` are
output environment variables injected by Pitchfork into provider
hooks—they are not read as user configuration overrides.

Secrets never come from `settings.json`. `PITCHFORK_API_TOKEN`
and `PITCHFORK_API_TOKEN_FILE` are the only token sources for
`fkd`. A server profile never inherits the ambient token. See
[Secrets and Guardrails](secrets-and-guardrails.md).

## Saved servers in `servers.json`

`servers.json` stores daemon profiles: name, URL, and how to
get a token. It never stores the token itself. Use
`fk servers add` to create a profile and `fk --server <name>`
to use one.

```jsonc
{
  "servers": [
    {
      "id": "home",
      "name": "Home",
      "url": "http://100.64.0.10:4790",
      "tokenEnv": "PITCHFORK_API_TOKEN"
    }
  ],
  "active": "home"
}
```

The file lives at `$XDG_CONFIG_HOME/pitchfork/servers.json`, or
`~/.config/pitchfork/servers.json` when `XDG_CONFIG_HOME` is
unset. `PITCHFORK_SERVERS_FILE` overrides the path. Writes use
`0600` file permissions, and each profile needs a unique `id`
and `name`. The `active` field names the default profile.
See [Remote Hosts](remote-hosts.md) for setup steps.
