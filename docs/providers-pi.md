# Pi provider

The `pi` provider runs `pi --mode rpc` and keeps that process alive for the active segment. Pitchfork exchanges NDJSON RPC with Pi and loads a temporary bridge extension for deferred MCP exposure, bearer-token handling, and certain tool approvals.

## Prerequisites and binary lookup

Install the Pi coding agent and make `pi` available to the daemon's `PATH`. Configure at least one usable Pi model and credential before starting a turn.

Health performs two probes:

```sh
pi --version
pi auth check --json
```

| Result               | Meaning                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `missing_executable` | `pi` returned `ENOENT`.                                                                           |
| `auth_required`      | `auth check` ran and did not report `ready`.                                                      |
| `ready`              | Version and auth check succeeded, or the auth-check fallback accepted a successful version probe. |
| `error`              | The version probe failed without the missing-binary case.                                         |

The fallback means `ready` is not as strict as Codex or Antigravity credential detection. If `pi auth check --json` is malformed or fails while `--version` succeeds, health can still report ready. A turn error remains authoritative.

## Authentication and configuration files

Use Pi's own login and credential configuration. The daemon's provider login metadata directs users to `~/.pi/agent/auth.json` and `pi --help` for setup. Pitchfork does not require a Pitchfork API key to call a local Pi model.

| Variable or setting      | Exact behavior                                                                                                    |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `~/.pi/agent/auth.json`  | Pi credential file referenced by daemon login metadata.                                                           |
| `PI_CODING_AGENT_DIR`    | Source directory for sanitized `models.json` during tool-free reflection; normally managed by Pi and Pitchfork.   |
| `PI_OFFLINE`             | Set to `1` only in Pitchfork's isolated reflection environment.                                                   |
| `PITCHFORK_MCP_TOKEN`    | Internal MCP bearer token. The bridge caches it and deletes it from the child environment before registering MCP. |
| `PITCHFORK_MCP_URL`      | Set in the normal Pi child environment to the segment's MCP URL.                                                  |
| `providers.pi.baseUrl`   | Stored in settings, but this native CLI adapter does not read it as its own API endpoint.                         |
| `providers.pi.apiKeyEnv` | Stored as a variable name, but this native adapter does not use it to create a Pi model client.                   |

Reflection copies only non-command provider and model definitions from Pi's `models.json`. It excludes executable API-key commands, MCP-related headers, extensions, settings, MCP auth, hooks, skills, context files, and prompt templates. It preserves selected API-key environment variables needed by the configured model provider, while excluding names containing `MCP`.

## Configure and troubleshoot

Use an explicit one-shot selection:

```sh
fk -p "Inspect the provider bridge" --provider pi
```

For persistent selection, see the Pi settings example above. Automatic fork routing can target `pi` by role, Wiki prefix, or title; see [Providers](providers.md).

| Symptom                                     | Check                                                         | Action                                                                                    |
| ------------------------------------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `missing_executable`.                       | Run `pi --version`.                                           | Install Pi or correct the daemon `PATH`.                                                  |
| Health is ready but a model call fails.     | Inspect `pi auth check --json` and `models.json`.             | Repair Pi credentials or select an available provider/model pair.                         |
| Model switch fails.                         | Check whether the ID includes a provider prefix.              | Use `provider/model` or ensure the bare ID matches exactly one discovered model.          |
| MCP tools are missing initially.            | Check the deferred exposure and direct-tool list.             | Use tool search for deferred tools or add required names to the eager list.               |
| Tools are blocked in `ask` mode.            | Inspect the bridge confirmation and read-only classification. | Approve the specific call or intentionally choose a broader permission mode.              |
| Reflection will not start.                  | Inspect the `--help` capability probe and inventory observer. | Use a Pi build that exposes the required flags; do not bypass the empty-inventory checks. |
| A turn ends as incomplete.                  | Look for a missing or unrecognized `stopReason`.              | Inspect native Pi logs and retry only after correcting the model or transport condition.  |
| Scratch state remains after an abrupt exit. | Check daemon shutdown and process-group cleanup.              | Normal stop removes the temporary directory; abrupt process termination can bypass it.    |

## What runs underneath

| Behavior           | Implementation                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------ |
| Provider ID        | `pi`                                                                                       |
| Default executable | `pi`                                                                                       |
| Launch mode        | `pi --mode rpc`                                                                            |
| Transport          | NDJSON RPC over child-process stdio                                                        |
| Prompt             | `{ type: "prompt", message }`                                                              |
| Steering           | `{ type: "steer", message }` injects into the active turn                                  |
| Interrupt          | `{ type: "abort" }` aborts the active turn and keeps the process and session               |
| Resume             | `--session <nativeSessionId>`                                                              |
| Model switch       | `set_model` with provider and model ID                                                     |
| Reasoning switch   | `set_thinking_level` with a supported level                                                |
| Stop               | Abort when appropriate, close stdin, terminate the process group, and remove scratch state |

Pi owns its native model provider configuration, tools, and session storage. Pitchfork does not replace those systems with a second agent loop.

## Models and reasoning

`pi --list-models` supplies model IDs. The parser combines the first two columns into `provider/model` IDs.

The adapter advertises `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. Initial model and thinking options are passed as `--model` and `--thinking`. Later changes use native RPC:

- A model ID with a slash sets the exact provider and model.
- A bare model ID searches the available model list for a matching provider.
- If no provider can be resolved, the adapter raises an error and requires a `provider/model` value.
- Reasoning changes use `set_thinking_level` only when the requested level differs from the active state.

```sh
fk -p "Summarize the failing test" --provider pi --model anthropic/claude-sonnet-4
```

Pi is one of the four IDs in the persistent default-provider Settings enum:

```json
{
  "defaultProvider": "pi",
  "defaultModel": "anthropic/claude-sonnet-4",
  "defaultReasoningLevel": "high",
  "providers": {
    "pi": {
      "enabled": true,
      "defaultModel": "anthropic/claude-sonnet-4"
    }
  }
}
```

Use IDs exposed by your own `pi --list-models`. The saved `defaultReasoningLevel` is not currently injected into each turn by the segment builder; explicit turn execution options reach the RPC switch.

## Permissions and tool approval

Pi advertises `ask`, `accept-edits`, `auto`, and `full`.

| Pitchfork mode | Launch and bridge behavior                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------------------------- |
| `full`         | Launch with `--approve`; trust project-local resources for the run.                                        |
| `ask`          | Launch with `--no-approve`; the bridge asks before non-read-only tools.                                    |
| `accept-edits` | Launch with `--no-approve`; the bridge allows `edit` and `write`, then asks for other non-read-only tools. |
| `auto`         | Launch with `--no-approve`; no additional `tool_call` confirmation hook is installed.                      |

In ask and accept-edits modes, the bridge treats `read`, `grep`, `find`, `ls`, `tool_search`, and MCP resource-list/read tools as read-only. It also honors a tool's `readOnlyHint` annotation. If no confirmation UI is available, it blocks the call. Denials return a block reason to Pi.

The source comments record verification against Pi 1.10.0: `--approve` trusts project-local files, while `--no-approve` ignores trust-gated project resources. The bridge supplies the additional approval behavior for the two interactive modes.

## MCP tool exposure and skills

The bridge extension registers Pitchfork's remote MCP server with `exposure: "deferred"`. Every configured eager tool receives `toolExposure: "direct"`. Other registered tools remain discoverable through Pi's deferred tool-search path. The MCP server receives the bearer token in headers; the token is removed from `process.env` after the extension reads it, preventing child shell tools from inheriting that variable through this path.

A positive `toolTimeoutSec` is copied into the MCP registration. Server name defaults to `pitchfork`.

When no materialized skill directories are supplied but portable skills exist, Pi receives a private skills root built from the descriptors. Skill slugs are sanitized, sorted, and deduplicated. Directories and `SKILL.md` files use restrictive permissions.

## Tool-free reflection

Pi explicitly supports tool-free scheduled reflection. Before running a restricted segment, the adapter probes `pi --help` for `--no-tools`, `--no-mcp`, and `--exclude-tools`. Lack of `--no-tools` fails closed.

A restricted segment uses an isolated scratch directory and arguments including:

- `--offline`
- `--no-session`
- `--no-tools`
- `--exclude-tools *` when supported
- `--no-extensions`
- `--no-mcp` when supported
- `--no-skills`
- `--no-prompt-templates`
- `--no-themes`
- `--no-context-files`
- `--no-approve`

A private observer records active tools, registered tools, and commands. Startup requires all three inventories to be empty, the commands RPC to succeed, and the process to remain alive with writable stdin. Any later tool call, tool result, or interaction request kills the process. Commands and steering are rejected in reflection, and the segment is not restorable.

## Streaming, steering, and resume

Pi events are translated from `message_update`, tool execution start/end, compaction completion, and `agent_end`. Text and thinking deltas are streamed separately. Usage is summed from assistant messages and marked as incremental rather than cumulative.

| Operation  | Behavior                                                                                   |
| ---------- | ------------------------------------------------------------------------------------------ |
| Steer      | Injects into the active turn and closes the steering request stream.                       |
| Interrupt  | Aborts only the active turn; the native session remains available for the next prompt.     |
| Resume     | Requires a native session ID and passes it with `--session`.                               |
| Stop       | Aborts an interrupt stop, terminates the process group, and deletes the scratch directory. |
| Retry      | `willRetry` clears accumulated output and emits `output_reset`.                            |
| Compaction | Native `compaction_end` becomes `native_compacted`.                                        |

An `agent_end` without a normal stop or abort reason is treated as an incomplete, non-retryable turn. A stop reason of error emits the native error message. An aborted turn completes with status `interrupted`, not as a generic failure.

## Source reference

Behavior in this page comes from `packages/providers/src/pi.ts`, shared RPC line and managed-process helpers in `packages/providers/src/helpers.ts`, and settings contracts in `packages/core/src/provider.ts` and `packages/core/src/settings.ts`.
