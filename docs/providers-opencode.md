# OpenCode provider

The `opencode` provider runs `opencode run --format json --thinking`. Each turn starts a CLI process, while OpenCode's session ID preserves the conversation across processes. An optional server attach URL supports an OpenCode server installation instead of only local CLI execution.

## Prerequisites and binary lookup

Install OpenCode, configure a provider, and make `opencode` available to the daemon's `PATH`. Health runs:

```sh
opencode --version
opencode providers list
```

| Result               | Meaning                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------- |
| `missing_executable` | The executable returned `ENOENT`.                                                                              |
| `auth_required`      | `providers list` succeeded but its output contained no configured-provider marker `●`.                         |
| `ready`              | The binary exists and at least one provider is configured, or the provider-list probe failed without `ENOENT`. |

The marker check depends on the installed OpenCode CLI's list format. Treat health as a readiness signal, not a token validation.

## Authentication and environment

Use OpenCode's native provider login flow. The adapter's health message directs users to `opencode providers login`. The daemon's provider metadata separately exposes `opencode auth login` as its login command. Use the command supported by your installed CLI version, then confirm the provider appears in `opencode providers list`.

| Variable or setting                   | Exact behavior                                                                                                                                         |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENCODE_CONFIG_CONTENT`             | Existing JSON is parsed as the base configuration; Pitchfork's generated MCP, skills, instructions, and permissions are merged over it.                |
| `OPENCODE_DISABLE_EXTERNAL_SKILLS`    | Set to `1` during read-only reflection.                                                                                                                |
| `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS` | Set to `1` during read-only reflection.                                                                                                                |
| `SegmentConfig.options.envVars`       | Merged with turn environment variables before generating the final config content.                                                                     |
| `providers.opencode.baseUrl`          | Stored in provider settings, but the native CLI adapter does not read it. The separate `--attach` constructor option is not populated from this field. |
| `providers.opencode.apiKeyEnv`        | Stored as a variable name, but the native adapter does not use it to log in.                                                                           |

If `OPENCODE_CONFIG_CONTENT` contains invalid JSON, the config builder starts from an empty object rather than preserving the malformed content.

## Configure and troubleshoot

Use an explicit provider selection:

```sh
fk -p "Review the current diff" --provider opencode
```

For a persistent default and model, use the settings example above. Automatic routing can target `opencode` by role, Wiki prefix, or title. See [Providers](providers.md) for rule precedence and account pooling.

| Symptom                           | Check                                                     | Action                                                                                                    |
| --------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `missing_executable`.             | Run `opencode --version`.                                 | Install OpenCode or fix the daemon `PATH`.                                                                |
| `auth_required`.                  | Run `opencode providers list` and inspect the `●` marker. | Complete the login command supported by your installed CLI.                                               |
| No models are returned.           | Run `opencode models` and check command success.          | Configure the desired provider or fix the CLI installation.                                               |
| Existing config disappears.       | Check `OPENCODE_CONFIG_CONTENT` for valid JSON.           | The builder discards invalid JSON; valid root objects are preserved outside generated keys.               |
| MCP is absent in reflection.      | Confirm the segment is marked read-only.                  | This is intentional isolation, not a configuration error.                                                 |
| Edits require approval in `auto`. | Inspect the generated permission rules.                   | `auto` allows edits but still asks for other tools; use `full` only within an intentional trust boundary. |
| A resumed conversation is wrong.  | Check the native session ID and CLI attach target.        | Ensure the same OpenCode installation and session store are used after process restarts.                  |
| A long response is incomplete.    | Check for a `length` stop reason.                         | Continue the same session with a requested follow-up; the adapter treats length as turn completion.       |

## What runs underneath

| Behavior              | Implementation                                             |
| --------------------- | ---------------------------------------------------------- |
| Provider ID           | `opencode`                                                 |
| Default executable    | `opencode`                                                 |
| Base arguments        | `opencode run --format json --thinking`                    |
| Working directory     | `--dir <cwd>`                                              |
| Model and reasoning   | `--model <model>` and `--variant <level>`                  |
| Existing conversation | `--session <nativeSessionId>`                              |
| Optional server       | `--attach <attachUrl>` from the adapter constructor        |
| Full permissions      | Additional `--auto` argument                               |
| Reflection            | Additional `--pure` argument with external skills disabled |
| Prompt                | Final argument after `--`                                  |
| Transport             | OpenCode JSON lines on stdout                              |

The adapter generates `OPENCODE_CONFIG_CONTENT` for each turn. That configuration includes MCP, instructions, skills, and permission rules, and can merge an existing JSON configuration string.

## Models and reasoning

Model discovery runs `opencode models`. The parser accepts lines that contain `/` and do not begin with `{`, producing IDs and labels with the same `provider/model` string.

The adapter advertises `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`. The selected reasoning level is passed as `--variant`, not as an OpenAI-style effort field.

```sh
fk -p "Trace the failing request" --provider opencode
```

OpenCode is one of the four IDs in the persistent default-provider Settings enum:

```json
{
  "defaultProvider": "opencode",
  "defaultModel": "anthropic/claude-sonnet-4",
  "defaultReasoningLevel": "high",
  "providers": {
    "opencode": {
      "enabled": true,
      "defaultModel": "anthropic/claude-sonnet-4"
    }
  }
}
```

Use an ID exposed by your installed CLI. The saved `defaultReasoningLevel` is stored in Settings but is not currently injected into per-turn execution options by the segment builder.

## Permissions and tool exposure

Pitchfork maps the advertised modes to OpenCode's last-match-wins permission rules:

| Pitchfork mode        | Generated rules                                  | Additional arguments |
| --------------------- | ------------------------------------------------ | -------------------- |
| `ask`                 | `{ "*": "ask" }`                                 | None.                |
| `accept-edits`        | `{ "*": "ask", "edit": "allow" }`                | None.                |
| `auto`                | `{ "*": "ask", "edit": "allow" }`                | `--auto`.            |
| `full`                | `{ "*": "allow" }`                               | `--auto`.            |
| `plan` or `read-only` | `{ "*": "ask", "edit": "deny", "bash": "deny" }` | None.                |

`plan` and `read-only` exist in the config builder but are not part of the adapter's four advertised permission modes. Normal interactive turns therefore use the first four rows.

OpenCode retains ownership of native tool execution and approval interactions. The adapter's interaction-resolution method is empty for CLI one-shot mode; HTTP attach permission replies can be handled separately by an integration using the attach constructor.

### Instructions, skills, and MCP

The generated configuration supports three native inputs:

- Existing `instructions` entries are preserved in append mode; replace mode clears them before adding Pitchfork's instruction file.
- Materialized or portable skill directories are added to `skills.paths`.
- The Pitchfork MCP server is added as a remote HTTP entry under its configured name or `pitchfork`.

A positive tool timeout becomes an OpenCode MCP `timeout` in milliseconds. A bearer token becomes the `Authorization` header with the `Bearer` scheme. In reflection, skills and MCP entries are removed.

Instruction files and materialized portable skills use mode `0600`; their temporary parent directory uses mode `0700`. The adapter removes that temporary state on segment cleanup.

## Streaming, steering, and resume

OpenCode JSON lines are translated by event type:

| Native event                                 | Pitchfork event                                                 |
| -------------------------------------------- | --------------------------------------------------------------- |
| `text` part                                  | `text_delta`                                                    |
| `reasoning` part                             | `thinking_delta`                                                |
| `tool_use` part                              | `tool_call`, plus a result when its state is completed or error |
| `step_finish` with token data                | Incremental `usage`                                             |
| `step_finish` with stop, end-turn, or length | `turn_completed`                                                |
| `error`                                      | Error plus failed completion                                    |

Session IDs can appear at the frame root or on the event part. The first safe ID is retained for resume.

| Operation | Behavior                                                                  |
| --------- | ------------------------------------------------------------------------- |
| Steer     | Queue-style `sendTurn`; no native injection into an active CLI process.   |
| Interrupt | Set an interrupt marker and send `SIGINT` with a two-second grace period. |
| Resume    | Pass the stored native session ID with `--session`.                       |
| Stop      | Send `SIGINT` or `SIGTERM`, close the stream, and remove temporary files. |

An interrupt exit is reported as `interrupted`, not failed. A nonzero exit without that marker emits the CLI stderr and a failed completion. A zero exit without a terminal event still produces a completed status from process exit.

A `length` stop reason is treated as completed. Clients must inspect the final text and usage if they need to distinguish a length-limited response from a normal stop.

## Source reference

Behavior in this page comes from `packages/providers/src/opencode.ts`, shared streaming and process helpers in `packages/providers/src/helpers.ts`, and provider settings in `packages/core/src/provider.ts` and `packages/core/src/settings.ts`.
