# Codex provider

The `codex` provider runs the native Codex `app-server` process and speaks JSON-RPC 2.0 over stdin and stdout. It keeps a live server and Codex thread per segment, which enables dynamic model discovery, native approvals, in-place steering, and interruption without discarding the thread.

## Prerequisites and binary lookup

Install a Codex CLI that includes `app-server`, `turn/start`, and `model/list`. Make `codex` available to the daemon's `PATH`. The adapter constructor can accept a test executable, but normal configuration uses the default name.

Health runs `codex --version`, then checks for authentication:

1. Read `CODEX_HOME` when set.
2. Otherwise use `~/.codex`.
3. Accept `auth.json` in that directory or a non-empty `OPENAI_API_KEY` environment variable.

| Result               | Meaning                                                              |
| -------------------- | -------------------------------------------------------------------- |
| `missing_executable` | `codex` was not found with `ENOENT`.                                 |
| `auth_required`      | The binary exists, but no recognized auth file or API key was found. |
| `ready`              | The version probe succeeded and one of those auth signals exists.    |

A recognized auth signal is not a live token validation. A turn can still report an authorization or quota error.

## Authentication and environment

Run `codex login` for a native Codex login. Alternatively, the health check recognizes `OPENAI_API_KEY`, but the adapter does not mint or manage vendor tokens.

| Variable or setting             | Exact behavior                                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------- |
| `CODEX_HOME`                    | Changes the directory used to find `auth.json`; defaults to `~/.codex`.                           |
| `OPENAI_API_KEY`                | Used by health as an auth signal and inherited by the child environment.                          |
| `PITCHFORK_MCP_TOKEN`           | Pitchfork's bearer-token name for its MCP server, not a Codex login variable.                     |
| `SegmentConfig.options.envVars` | Merged into the app-server environment and mapped to valid shell environment policy entries.      |
| `providers.codex.baseUrl`       | Stored in settings, but the native app-server adapter does not read it.                           |
| `providers.codex.apiKeyEnv`     | Stored as a variable name, but the native adapter does not use it to create an app-server client. |

When Pitchfork configures an MCP bearer token, the adapter sets `PITCHFORK_MCP_TOKEN` for the child and adds that name to `shell_environment_policy.exclude`. This keeps the MCP token out of shell commands. Other valid environment entries are sorted and set through `shell_environment_policy.set.<name>`; the MCP token name is never copied into those entries.

## Configure and select

Use the persistent default-provider setting or an explicit one-shot provider:

```json
{
  "defaultProvider": "codex",
  "providers": {
    "codex": {
      "enabled": true
    }
  }
}
```

```sh
fk -p "Inspect the failing test" --provider codex --model gpt-5.4
```

Automatic fork rules can target `codex` by role, Wiki prefix, or title. See [Providers](providers.md) for precedence and account rotation.

## What runs underneath

| Behavior              | Implementation                                                                      |
| --------------------- | ----------------------------------------------------------------------------------- |
| Provider ID           | `codex`                                                                             |
| Default executable    | `codex`                                                                             |
| Launch arguments      | `codex app-server`                                                                  |
| Protocol              | JSON-RPC 2.0 over stdio                                                             |
| Initialization        | `initialize`, then an `initialized` notification with experimental API enabled      |
| New conversation      | `thread/start`                                                                      |
| Existing conversation | `thread/resume` with the stored thread ID                                           |
| New user input        | `turn/start`                                                                        |
| Steering              | `turn/steer`, including the active turn ID when known                               |
| Interrupt             | `turn/interrupt` for only the active turn                                           |
| Model catalog         | `model/list` on the existing server or a short-lived app-server                     |
| Stop                  | Best-effort active-turn interrupt, then close stdin and terminate the process group |

The server process remains live while the segment is active. Starting or stopping one turn does not replace the Codex thread unless resume fails or the runtime explicitly seals the segment.

## Models, reasoning, and service tier

Codex model discovery uses `model/list`. The parser:

- Accepts `data` or `models` arrays.
- Skips entries marked hidden.
- Reads `model` or `id`.
- Uses `displayName` when present.
- Preserves `contextWindow` and `isDefault`.
- Reads `supportedReasoningEfforts` into model-specific reasoning levels.

The adapter capability levels are `low`, `medium`, `high`, and `xhigh`. An existing live server is queried first. If that fails, a new app-server performs initialization and `model/list` with a ten-second deadline, then terminates.

Select Codex and a discovered model with:

```sh
fk -p "Trace the failing request" --provider codex
```

Reasoning level and model can also arrive as turn execution options. The initial thread receives them through `buildCodexThreadParams`. A non-empty turn-level `serviceTier` overrides the thread tier. An empty or whitespace-only value leaves the tier unchanged, and the special value `default` is normalized to Codex's unset service-tier representation.

The persistent default-provider Settings enum includes `codex`. A typical `settings.json` entry is:

```json
{
  "defaultProvider": "codex",
  "defaultModel": "gpt-5.4",
  "defaultReasoningLevel": "high",
  "providers": {
    "codex": {
      "enabled": true,
      "defaultModel": "gpt-5.4"
    }
  }
}
```

Use IDs discovered by your installed Codex CLI. The current runtime segment builder does not inject the saved `defaultReasoningLevel` into every turn; per-turn execution options are the path that reaches `turn/start`.

## Permissions and native approvals

Pitchfork maps its four permission modes to Codex approval policy and sandbox mode:

| Pitchfork mode | Approval policy | Sandbox              |
| -------------- | --------------- | -------------------- |
| `ask`          | `on-request`    | `workspace-write`    |
| `accept-edits` | `on-request`    | `workspace-write`    |
| `auto`         | `on-request`    | `workspace-write`    |
| `full`         | `never`         | `danger-full-access` |

Server requests cover command approval, permissions, file changes, MCP elicitation, and user input. Normal modes surface them as Pitchfork interactions. Approval responses map to accept or decline, permission grants use turn scope, and user answers are returned to `item/tool/requestUserInput`.

In `full` mode, the adapter auto-accepts provider tool, command, and MCP approval requests except explicit user-input questions. This follows the native bypass mode and should be used only within an intentional trust boundary.

For linked Git worktrees, the adapter validates workspace backlinks and adds safe Git metadata roots to `workspace-write`. It can include the worktree Git directory, objects, and the exact ref/log paths needed for staging and commits. Detached HEAD and unsafe ref paths fail this additional-root validation closed.

## Instructions, MCP, and skills

System instructions use Codex's native instruction fields:

- Append mode supplies `developerInstructions`.
- Replace mode supplies `baseInstructions`.

A remote Pitchfork MCP server is added under its configured name, or `pitchfork` when unnamed. The entry contains the URL, optional `bearer_token_env_var`, and tool timeout. The default MCP tool timeout is 900 seconds; `SegmentConfig.toolTimeoutSec` overrides it.

Skill directories are normalized to unique absolute paths and supplied through `skills/extraRoots/set`. Unsupported-method errors from older app-server builds do not fail startup when the process remains alive.

Codex does not advertise tool-free reflection. `startSegment` rejects a read-only reflection config even though the app-server could run commands.

## Streaming, steering, and resume

The notification translator handles thread start, turn start, text deltas, reasoning deltas, command execution, MCP calls, file changes, item completion, cumulative token usage, and turn completion.

| Operation                | Behavior                                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------------------------- |
| Steer                    | `turn/steer` injects into the active thread and includes `expectedTurnId` when available.            |
| Interrupt                | `turn/interrupt` aborts the active turn while keeping the app-server and thread alive.               |
| Resume                   | `thread/resume` requires a stored native thread ID.                                                  |
| Stop                     | Closes the active event stream, attempts an interrupt, then terminates the app-server process group. |
| Foreign or late response | Pending requests are resolved or rejected when the process exits; stale state is removed.            |

An unexpected process exit before turn completion emits an error and a failed completion. It does not pretend that a closed pipe was a successful turn. On `item/completed`, a nonzero exit code other than `1` without `status: "failed"` is currently treated as `ok: true`.

## Provider-specific troubleshooting

| Symptom                                    | Check                                                                        | Action                                                                                       |
| ------------------------------------------ | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `missing_executable`.                      | Run `codex --version`.                                                       | Install the Codex CLI or fix `PATH`.                                                         |
| `auth_required`.                           | Check `CODEX_HOME`, `auth.json`, and `OPENAI_API_KEY`.                       | Run `codex login` or restore the intended credential.                                        |
| `model/list` returns no models.            | Check app-server support, process health, and the ten-second probe deadline. | Update the CLI or inspect native stderr; the adapter returns an empty list on probe failure. |
| `Codex RPC timeout`.                       | Inspect initialization, `thread/start`, and `turn/start` responses.          | Retry only transient failures; persistent timeouts need native process diagnosis.            |
| Approval never appears.                    | Check whether the segment is in `full` mode.                                 | Full mode auto-accepts most provider approvals by design.                                    |
| Git staging fails under `workspace-write`. | Inspect linked-worktree backlinks and added writable roots.                  | Use a supported linked worktree or intentionally select a broader permission mode.           |
| MCP calls time out.                        | Check `toolTimeoutSec` and the default 900-second ceiling.                   | Fix MCP connectivity before increasing the timeout.                                          |
| Steering has no effect.                    | Confirm the thread and active turn ID are live.                              | Send a new turn or resume after a sealed segment if native steering is no longer applicable. |

## Source reference

Behavior in this page comes from `packages/providers/src/codex.ts`, shared process and transport helpers in `packages/providers/src/helpers.ts`, and settings definitions in `packages/core/src/settings.ts`.
