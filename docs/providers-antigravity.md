# Antigravity provider

The `antigravity` provider runs the native `agy` CLI with NDJSON input and output. Pitchfork creates a private local plugin for rules, skills, MCP, and hooks, then resumes the vendor conversation with its native conversation ID.

## Prerequisites and binary lookup

Install the Antigravity CLI, sign in, and make `agy` available to the daemon's `PATH`. Health first runs:

```sh
agy --version
```

If the binary is missing, health returns `missing_executable`. The model probe separately runs `agy models`; a failed command returns an empty list rather than a fabricated catalog.

## Authentication and environment

Run `agy login` when the adapter reports `auth_required`. Health checks these credential locations in order and treats the first existing file as a positive auth signal:

1. `~/.gemini/antigravity-cli/antigravity-oauth-token`
2. `~/.gemini/antigravity-cli/oauth_creds.json`
3. `~/.gemini/oauth_creds.json`

| Variable or setting               | Exact behavior                                                                               |
| --------------------------------- | -------------------------------------------------------------------------------------------- |
| `SegmentConfig.options.envVars`   | Merged with turn environment variables and copied to the `agy` child.                        |
| `providers.antigravity.baseUrl`   | Stored in settings, but the CLI adapter does not read it.                                    |
| `providers.antigravity.apiKeyEnv` | Stored as a variable name, but the CLI adapter does not use it for Antigravity login.        |
| `PITCHFORK_MCP_TOKEN`             | Not used by this adapter; MCP authorization is placed directly in the private plugin config. |

### Optional Pact hook variables

Antigravity can bridge its native `PreToolUse` hook to `blood-pact`. The adapter reads only this exact group:

| Variable                    | Required for                                                         |
| --------------------------- | -------------------------------------------------------------------- |
| `PITCHFORK_PACT_MODE`       | `shadow` or `enforce`; other or missing values disable this bridge.  |
| `PITCHFORK_PACT_BIN`        | Binary path; required with either valid mode.                        |
| `PITCHFORK_PACT_CONFIG_DIR` | Pact config directory; required with either valid mode.              |
| `PITCHFORK_PACT_STATE_DIR`  | Pact state directory; required with either valid mode.               |
| `PITCHFORK_PACT_SCOPE`      | Optional scope passed only when safe for the tool working directory. |

In `enforce` mode, startup fails if the binary is absent or not executable, or if a required path is missing. The hook has a five-second execution timeout. Shadow mode allows calls when the hook itself cannot parse input or produce a decision; enforce mode denies invalid input and abnormal hook execution. An `ask` decision is denied in this unattended bridge rather than allowed to disappear through native skip-permissions behavior.

## Configure and troubleshoot

Use automatic routing or an explicit provider:

```json
{
  "providers": {
    "antigravity": {
      "enabled": true,
      "defaultModel": "<model-id>"
    }
  }
}
```

```sh
fk -p "Review the streaming behavior" --provider antigravity
```

| Symptom                            | Check                                                                             | Action                                                                                         |
| ---------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `missing_executable`.              | Run `agy --version` in the daemon environment.                                    | Install the CLI or correct `PATH`.                                                             |
| `auth_required`.                   | Check the three credential paths.                                                 | Run `agy login` and confirm the expected credential file exists.                               |
| No models are returned.            | Run `agy models` and inspect command success.                                     | Restore login or network access; model discovery failure returns an empty list.                |
| Rules or skills do not load.       | Check private plugin creation and `--add-dir`.                                    | Inspect directory ownership, permissions, symlink safety, and temporary-root cleanup.          |
| Enforce mode will not start.       | Check all `PITCHFORK_PACT_*` values.                                              | Supply the exact binary and directories; make the binary executable.                           |
| MCP tools are discovered late.     | Check the configured eager list.                                                  | Add required tools to `eagerTools`; otherwise lazy loading is intentional.                     |
| A resumed session fails.           | Look for conversation-not-found, archived, corrupt, or invalid-argument messages. | The adapter may replace the conversation and emit `session_replaced` with `contextLost: true`. |
| A long prompt or rule is rejected. | Check native argument and file-size limits.                                       | Prompts already use stdin; rule overflow is split automatically at UTF-8-safe boundaries.      |

## What runs underneath

| Behavior              | Implementation                                                            |
| --------------------- | ------------------------------------------------------------------------- |
| Provider ID           | `antigravity`                                                             |
| Default executable    | `agy`                                                                     |
| Transport             | NDJSON over child-process stdin and stdout                                |
| Turn arguments        | `--input-format stream-json --output-format stream-json`                  |
| Prompt                | One JSON `user` frame written to stdin                                    |
| Existing conversation | `--conversation <nativeSessionId>`                                        |
| Model and effort      | `--model <model>` and `--effort <level>` when compatible                  |
| Permissions           | Native `--mode` or `--dangerously-skip-permissions` mapping               |
| Plugin mount          | `--add-dir <private-plugin-root>`                                         |
| Process lifecycle     | One CLI process per turn, with conversation state retained by Antigravity |

The prompt is not placed in `argv`. Approval and question replies are also written as JSON frames to stdin while the turn runs.

## Models and reasoning

`agy models` returns tab-separated model ID and label output, with a fallback that reads whitespace-separated lines. Header lines, separators, and fetch notices are ignored.

The adapter advertises reasoning levels `none`, `low`, `medium`, `high`, `xhigh`, and `max`. It maps `minimal` to `low`. A model ID can include a tier suffix such as `-low`, `-medium`, `-high`, `-xhigh`, or `-max`; the adapter only passes `--effort` when it agrees with that suffix.

```sh
fk -p "Inspect the stream parser" --provider antigravity
```

Antigravity is one of the four IDs in the persistent default-provider Settings enum. A provider entry can store its default model:

```json
{
  "defaultProvider": "antigravity",
  "defaultModel": "<model-id>",
  "defaultReasoningLevel": "high",
  "providers": {
    "antigravity": {
      "enabled": true,
      "defaultModel": "<model-id>"
    }
  }
}
```

Replace `<model-id>` with an ID returned by your installed `agy models`. The saved `defaultReasoningLevel` is stored in Settings but is not copied into the current runtime's per-turn options, so explicit turn options are the reliable execution path.

## Permissions and tool exposure

The adapter advertises `ask`, `accept-edits`, `auto`, and `full`.

| Pitchfork mode | Antigravity arguments              |
| -------------- | ---------------------------------- |
| `ask`          | No additional permission argument. |
| `accept-edits` | `--mode accept-edits`.             |
| `auto`         | `--mode auto`.                     |
| `full`         | `--dangerously-skip-permissions`.  |

Approval and user-question events are surfaced through Pitchfork. An approval reply contains `approved: true` or `false`, an optional reason, and the interaction ID. A question reply returns answers and optional free text.

The private plugin also installs a hook that denies Antigravity's native `schedule` tool. Pitchfork's scheduled message and automation tools remain available. Use [Automations](automations.md) for supported one-shot and recurring jobs.

### MCP exposure

Antigravity lazy-loads MCP tools by default. The adapter's plugin config lists Pitchfork's HTTP server and bearer authorization header. Each name in `eagerTools` is marked `{ "eager": true }`; tools not listed remain lazy.

Read-only reflection does not receive the MCP config, skills, or other external context. The adapter does not advertise tool-free reflection, so the runtime rejects scheduled silent reflection for this provider.

## Instructions, skills, and hooks

The plugin is prepared under a private temporary root and mounted with `--add-dir`. Its files include:

- `plugin.json`
- `hooks.json`
- Optional `mcp_config.json`
- `rules/AGENTS.md` and numbered overflow rule files
- Optional `skills/<slug>/SKILL.md`

Antigravity has a 24,000-byte per-file rule cap. The adapter targets 22,000 bytes per chunk with safety room, splits on UTF-8 codepoint boundaries, and adds `trigger: always_on` frontmatter to overflow rule files. If the plugin cannot be created, instructions fall back to a `<system_instructions>` block in the first prompt.

Skills can come from materialized directories or portable descriptors. The adapter copies skill folders with symlinks dereferenced, validates slugs, deduplicates collisions deterministically, and uses mode `0700` for directories and `0600` for files. Read-only reflection removes the skills directory.

The optional Pact hook protects native file, shell, web, and related tools. Its matcher covers tool names such as `run_command`, `bash`, `read_file`, `write_file`, `edit_file`, `apply_patch`, `search_web`, and `read_url_content`.

## Streaming, steering, and resume

The translator consumes init, step, text, thinking, tool, approval, usage, result, and error frames. It records conversation IDs, per-step tool state, token usage, reasoning tokens, and context-window values. Gemini-style prompt counts exclude cached tokens from the uncached input total.

| Operation | Behavior                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Steer     | Queue-style delivery as another turn; no active-turn injection.                                                                |
| Interrupt | `SIGINT` with a two-second grace period while keeping the conversation ID and plugin root.                                     |
| Resume    | `--conversation <nativeSessionId>` after validating the stored ID.                                                             |
| Stop      | Terminate active and retiring process groups, close streams, and remove the private plugin root when no other segment uses it. |

A new turn supersedes a still-active prior turn. The adapter interrupts that prior process and emits an interrupted completion before starting the replacement.

## Recovery and provider-specific behavior

Antigravity has explicit recovery for invalid upstream arguments and unusable conversations:

| Failure                                                                                          | Adapter response                                                                                                    |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Resumed conversation is missing, archived, expired, corrupt, or rejected with zero started steps | Start a fresh conversation and hydrate the full prompt again.                                                       |
| Mid-turn `INVALID_ARGUMENT` after tool steps                                                     | Continue the same conversation once with a prompt that asks the model to inspect completed work and finish cleanly. |
| Invalid argument on a normal start                                                               | Report a retryable error with code `invalid_argument` and recommend a restart.                                      |
| Unresumable session                                                                              | Clear the bad conversation ID and report a non-retryable session-expired hint.                                      |

When output has already been emitted before a retry, the adapter emits `output_reset` so the client does not display a discarded attempt as final history. This recovery preserves completed tool work where a same-session continuation is safe.

## Source reference

Behavior in this page comes from `packages/providers/src/antigravity.ts`, shared prompt, line, and process helpers in `packages/providers/src/helpers.ts`, and provider settings in `packages/core/src/settings.ts`.
