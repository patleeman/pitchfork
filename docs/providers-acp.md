# ACP provider

The ACP provider runs an Agent Client Protocol agent over stdio and uses JSON-RPC 2.0 protocol version 1. Pitchfork can use the default `acp` executable, one of the 11 built-in catalog entries, a validated registry launch, or a custom local command.

## Prerequisites and binary lookup

For the default adapter, install an ACP agent executable named `acp`. For a catalog agent, install the binary or package runner required by its launch command. For a custom agent, supply a command and arguments through an extension or adapter construction.

Health first runs the selected command with `--version`. It then starts a temporary segment and performs a real `initialize` handshake. The probe process is always torn down.

| Result               | Meaning                                                          |
| -------------------- | ---------------------------------------------------------------- |
| `missing_executable` | The command returned `ENOENT`.                                   |
| `ready`              | Version probe and initialization succeeded.                      |
| `needs_login`        | Initialization failed with a recognized recovery-hint signature. |
| `unavailable`        | Initialization failed for another reason.                        |

Some agents reject `--version` even when they can initialize. The handshake result therefore provides an important second signal, but a successful health probe does not validate the agent's credentials for every future model call.

## Authentication and environment

ACP has no single vendor authentication variable. Authentication belongs to the selected agent. A common setup is to log in with that agent's own CLI before launching it through ACP.

| Input                           | Exact behavior                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `command.env`                   | Copied into the child environment after the daemon environment and before segment overrides.                                    |
| `SegmentConfig.options.envVars` | Validated and copied last, so it can override command environment values.                                                       |
| `providers.acp.enabled`         | Allows or disables automatic selection of the generic ACP adapter.                                                              |
| `providers.acp.defaultModel`    | Stored in settings, but this adapter has an empty model catalog and does not pass a model to `session/new` or `session/prompt`. |
| `providers.acp.baseUrl`         | Stored in settings, but the ACP stdio adapter does not use it as an HTTP endpoint.                                              |
| `providers.acp.apiKeyEnv`       | Stored as a variable name, but the adapter does not read the named key or add it to the child environment.                      |

Do not place raw secrets in `settings.json`. Put credentials in the agent's own credential store or in validated environment configuration. Never use the rejected process-injection variables listed above.

## Configure and troubleshoot

Use the generic provider explicitly:

```sh
fk -p "Review the current change" --provider acp
```

The persistent `defaultProvider` Settings enum includes `acp` and every built-in `KNOWN_ACP_AGENTS` id (`packages/cli/src/settings.ts`). To expose a custom or uncurated catalog agent as its own ID, register a dedicated adapter through an extension as shown above.

| Symptom                                | Check                                                                                | Action                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `missing_executable`.                  | Run the selected command with `--version`.                                           | Install the agent or configure a valid custom command.                                                                       |
| Initialization times out.              | Check the default ten-second handshake deadline and agent logs.                      | Start the agent manually, verify stdio JSON-RPC, then increase `handshakeTimeoutMs` only for a trusted slow launcher.        |
| Registry agents do not appear.         | Check which adapter IDs were registered.                                             | Register the desired catalog entry; built-in catalog presence does not create daemon providers automatically.                |
| `unverified launch form`.              | Inspect distribution type, package name, arguments, and environment.                 | Use a validated npx/uvx form or explicitly opt in to a trusted registry command.                                             |
| `Dangerous ACP ... env key`.           | Inspect command and segment environment maps.                                        | Remove process-loader, interpreter, shell, network-certificate, or SSH injection variables.                                  |
| No approval is shown.                  | Check whether the agent sent `session/request_permission` and the session IDs match. | Repair the agent request; foreign-session requests are cancelled by design.                                                  |
| Resume loses context.                  | Look for `session_replaced`.                                                         | The adapter tried `session/load`, then created a new session after failure.                                                  |
| Model or reasoning cannot be selected. | Inspect adapter capabilities and prompt parameters.                                  | Use the agent's own model configuration; ACP adapter discovery and reasoning are empty.                                      |
| A stop hangs.                          | Inspect process-group shutdown and pending interactions.                             | Normal stop rejects pending work and signals the group; do not leave an agent running outside Pitchfork's managed lifecycle. |

## What runs underneath

| Behavior            | Implementation                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------- |
| Default provider ID | `acp`                                                                                       |
| Default command     | `acp` with no arguments                                                                     |
| Protocol            | Agent Client Protocol, version 1                                                            |
| Transport           | Newline-delimited JSON-RPC 2.0 over child-process stdio                                     |
| Initialize          | `initialize` with read/write filesystem client capabilities disabled and terminal disabled  |
| New conversation    | `session/new` with cwd and MCP servers                                                      |
| Resume              | `session/load` with the stored session ID                                                   |
| Prompt              | `session/prompt` with one text content block                                                |
| Interrupt           | `session/cancel` notification                                                               |
| Updates             | `session/update` notifications translated to canonical events                               |
| Stop                | Kill the managed process group after rejecting pending requests and cancelling interactions |

The default daemon registry contains the generic `acp` adapter plus every installed built-in agent from `KNOWN_ACP_AGENTS` (or any entry explicitly enabled in `settings.json` under `providers.<id>.enabled`). It skips `acp-opencode` unless explicitly enabled because the native `opencode` adapter is already registered.

## Built-in ACP agents

`KNOWN_ACP_AGENTS` contains these exact entries:

| ID             | Name               | Description                 | Launch command             |
| -------------- | ------------------ | --------------------------- | -------------------------- |
| `acp-gemini`   | Gemini CLI         | Google Gemini via ACP.      | `gemini --acp`             |
| `acp-cursor`   | Cursor Agent       | Cursor agent via ACP.       | `cursor-agent agent stdio` |
| `acp-grok`     | Grok Build         | xAI Grok Build via ACP.     | `grok agent stdio`         |
| `acp-copilot`  | GitHub Copilot CLI | GitHub Copilot CLI via ACP. | `copilot --acp --stdio`    |
| `acp-goose`    | Goose              | Goose via ACP.              | `goose acp`                |
| `acp-qwen`     | Qwen Code          | Qwen Code via ACP.          | `qwen --acp`               |
| `acp-kimi`     | Kimi Code          | Kimi Code via ACP.          | `kimi --acp`               |
| `acp-mistral`  | Mistral Vibe       | Mistral Vibe via ACP.       | `vibe --acp`               |
| `acp-omp`      | omp                | omp via ACP.                | `omp acp`                  |
| `acp-hermes`   | Hermes Agent       | Hermes Agent via ACP.       | `hermes acp`               |
| `acp-opencode` | OpenCode (ACP)     | OpenCode via ACP.           | `opencode acp`             |

The first six entries are marked featured: Gemini, Cursor, Grok, Copilot, Goose, and Qwen. Every entry has built-in source. Authentication remains the selected agent's responsibility; Pitchfork does not create vendor accounts or store their OAuth tokens.

## Registry loading and safety

Unless a custom URL is supplied, registry loading uses:

```text
https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json
```

The default registry limit is 2 MiB, and the default fetch/cache timeout is five seconds. Loading follows this order:

1. Fetch and parse the live registry when offline mode is false.
2. Read `acp-registry.json` from the supplied cache directory.
3. Return `KNOWN_ACP_AGENTS`.

The loader never throws for a network, timeout, cache, or registry-format failure. It writes valid live results to the cache when possible. Content-length and streamed-byte checks both enforce the size limit. An oversized response falls back rather than entering the parser.

Registry entries are normalized from `distribution.npx`, `distribution.uvx`, or `distribution.binary`. `npx` is preferred over `uvx`, which is preferred over a binary.

### Launch validation

For registry-derived agents, the safe runner forms are:

```text
npx -y <validated-package> [validated-args...]
uvx <validated-package> [validated-args...]
```

Package names must satisfy the npm or PyPI grammar. Leading hyphens, parent directory markers, shell metacharacters, control characters, and null bytes are rejected. Arguments use a separate safe-argument check.

Binary registry entries describe downloadable platform archives. Their bare command is not launchable by default. `acpAdapterForEntry()` rejects them unless the caller explicitly sets `allowUnverifiedRegistryCommand: true`. That opt-in is for trusted registry commands only; it does not make arbitrary untrusted edits to the entry safe.

All command environment maps are validated before spawn. Keys must match an environment-variable grammar, values must be strings without null bytes, and dangerous keys are rejected even in custom commands.

| Rejected exact keys     |
| ----------------------- |
| `PATH`                  |
| `LD_PRELOAD`            |
| `LD_LIBRARY_PATH`       |
| `LD_AUDIT`              |
| `NODE_OPTIONS`          |
| `NODE_PATH`             |
| `PYTHONPATH`            |
| `PYTHONSTARTUP`         |
| `PERL5LIB`              |
| `PERL5OPT`              |
| `RUBYLIB`               |
| `RUBYOPT`               |
| `DYLD_INSERT_LIBRARIES` |
| `DYLD_LIBRARY_PATH`     |
| `BASH_ENV`              |
| `ENV`                   |
| `IFS`                   |
| `SHELLOPTS`             |
| `BASHOPTS`              |
| `SSL_CERT_FILE`         |
| `SSL_CERT_DIR`          |
| `GIT_SSH_COMMAND`       |

The check is case-insensitive. It also rejects every key with the prefixes `LD_`, `DYLD_`, or `PYTHON`. Registry environment maps are filtered before launch; segment environment validation still runs when the process starts.

## Custom ACP agents

An adapter can be constructed with an explicit `command` or `customCommand`:

```ts
import { AcpProviderAdapter } from "@pitchfork/providers";

const agent = new AcpProviderAdapter({
  id: "acp-my-agent",
  customCommand: {
    command: "my-acp-agent",
    args: ["serve", "--stdio"],
    env: {
      MY_AGENT_MODE: "stdio",
    },
  },
});
```

Use `acpAdapterForCommand()` to create an adapter from a command object. Register it through an extension's `api.registerProvider()` with the `providers:register` capability. See [Extensions](extensions.md) for approval and registration rules.

For a trusted built-in catalog entry, use `acpAdapterForEntry()` rather than assembling a registry command by hand. Built-in entries receive the same spawn-command and environment validation. Direct custom adapters are not subjected to the registry's npx/uvx-only runner restriction, but their command and environment still pass the safety checks.

A custom provider ID should be unique in the registry. Registration fails closed when an adapter already has the same ID.

## Models, reasoning, and permissions

`listModels()` returns an empty array. The adapter advertises no reasoning levels and does not support tool-free reflection.

All four Pitchfork permission modes are advertised, but ACP translates them to the agent's native `session/request_permission` options:

| Pitchfork response                  | Selected ACP option kind            |
| ----------------------------------- | ----------------------------------- |
| `allow`                             | `allow_once`                        |
| `allow_session`                     | `allow_always`, then `allow_once`   |
| `deny`                              | `reject_once`, then `reject_always` |
| User question or no matching option | `cancelled`                         |

If no option matches, ACP returns `outcome: "cancelled"` rather than guessing an option ID. Permission requests for a foreign or missing session are cancelled immediately.

## Instructions, MCP, and streaming

System instructions are not sent as a dedicated ACP initialization or prompt field by this adapter. The agent controls its own instruction and context loading.

For normal segments, `session/new` and `session/load` receive an HTTP MCP server named `pitchfork` unless configured otherwise. A bearer token becomes an `Authorization` header. Read-only reflection sends an empty MCP server list, but does not advertise tool-free reflection and is not restorable.

The update translator handles:

- `agent_message_chunk` as text deltas.
- `agent_thought_chunk` as thinking deltas.
- `tool_call` as a tool call and an immediate result when completed or failed.
- `tool_call_update` as a completed or failed result.
- `usage_update` as context-window used and maximum tokens.

Session IDs are bound only when the state has no ID yet. Updates for a foreign session are ignored.

## Resume and recovery

Resume requires a stored native session ID. The adapter starts or reuses the agent process and calls `session/load`. If the process respawns and cannot reload that session, it creates a new conversation and emits:

- `session_replaced`
- A new native session ID
- The failure reason
- `contextLost: true`

This makes a lost conversation visible instead of silently presenting the new context as the old one.

Interrupt sends `session/cancel` without waiting for a response ID. A clean EOF during an active prompt is a failure, not a completed turn. Pending RPC calls are rejected, pending interactions are cancelled, and the active stream receives an error and failed completion when appropriate.

## Source reference

Behavior in this page comes from `packages/providers/src/acp.ts`, shared command execution and process helpers in `packages/providers/src/helpers.ts`, and provider contracts in `packages/core/src/provider.ts`.
