# Providers

Pitchfork is a **meta-harness**. It runs a real coding-agent harness underneath each agent task and translates that harness's events into Pitchfork's ledger and client views. It does not replace Claude Code, Codex, Antigravity, Pi, OpenCode, or an ACP agent with a smaller wrapper.

Pitchfork also runs **decision models** for message classification, Project tagging, wake-delta checks, relevant Wiki hints, and the Attention backstop. Agent providers and decision providers are separate systems with separate settings and credentials.

## Agent providers

The daemon registers these adapters in `packages/providers/src/`:

| Provider ID   | Native harness underneath   | Pitchfork integration                             | Best fit                                              |
| ------------- | --------------------------- | ------------------------------------------------- | ----------------------------------------------------- |
| `claude-code` | Claude Code CLI             | Streamed `stream-json` over stdin/stdout          | Claude Code sessions, native permissions, MCP, resume |
| `codex`       | Codex `app-server`          | JSON-RPC 2.0 over stdio                           | Codex threads, dynamic model discovery, steering      |
| `antigravity` | Antigravity `agy` CLI       | NDJSON stream and local plugin directory          | Antigravity models, rules, skills, MCP, usage         |
| `pi`          | Pi `--mode rpc`             | JSON-RPC-style NDJSON and ephemeral extension     | Pi models, deferred MCP, tool-call approval           |
| `opencode`    | OpenCode CLI                | `opencode run --format json`, optional attach URL | OpenCode sessions, models, permissions, MCP           |
| `acp`         | Agent Client Protocol agent | JSON-RPC 2.0 over stdio, protocol version 1       | ACP agents and custom local agent commands            |

Each adapter keeps the vendor's native conversation identity. Pitchfork stores that identity as `nativeSessionId` and uses the adapter's resume method when a segment starts again. See [Concepts](concepts.md) for segments and native sessions.

### Capability matrix

| Provider ID   | Steer mode | Resume | Usage | Reasoning levels                                          | Tool-free reflection |
| ------------- | ---------- | ------ | ----- | --------------------------------------------------------- | -------------------- |
| `claude-code` | Queue      | Yes    | Yes   | `low`, `medium`, `high`, `xhigh`, `max`                   | Yes                  |
| `codex`       | Inject     | Yes    | Yes   | `low`, `medium`, `high`, `xhigh`                          | No                   |
| `antigravity` | Queue      | Yes    | Yes   | `none`, `low`, `medium`, `high`, `xhigh`, `max`           | No                   |
| `pi`          | Inject     | Yes    | Yes   | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | Yes                  |
| `opencode`    | Queue      | Yes    | Yes   | `minimal`, `low`, `medium`, `high`, `xhigh`, `max`        | No                   |
| `acp`         | Queue      | Yes    | Yes   | None advertised                                           | No                   |

All six adapters advertise the `ask`, `accept-edits`, `auto`, and `full` permission modes. Mapping differs by harness. Scheduled silent reflection requires the adapter to enforce tool-free execution, so only `claude-code` and `pi` can serve that runtime path.

## Select an agent provider

Use `--provider` for one non-interactive turn:

```sh
fk -p "Inspect the failing test and propose a fix" --provider codex
fk -p "Review this diff" --provider claude-code --model opus
```

The CLI also accepts `--model <m>`. An explicit provider switches an existing Main segment and resumes or restarts its native session according to the adapter. `PITCHFORK_DEFAULT_PROVIDER` and `PITCHFORK_DEFAULT_MODEL` can supply defaults when the daemon starts.

For a persistent default, edit `<dataDir>/settings.json`:

```json
{
  "defaultProvider": "codex",
  "defaultModel": "gpt-5.4",
  "defaultReasoningLevel": "high",
  "pinnedModels": [
    { "provider": "codex", "model": "gpt-5.4" },
    { "provider": "pi", "model": "anthropic/claude-sonnet-4" }
  ],
  "providers": {
    "codex": {
      "enabled": true,
      "defaultModel": "gpt-5.4"
    },
    "pi": {
      "enabled": false
    }
  },
  "runtime": {
    "defaultPermissionMode": "ask"
  }
}
```

The persistent `defaultProvider` enum comes from `BUILTIN_DEFAULT_PROVIDERS` (`packages/cli/src/settings.ts`): `claude-code`, `codex`, `antigravity`, `pi`, `opencode`, `acp`, and every built-in `KNOWN_ACP_AGENTS` id. The provider map itself accepts any non-empty provider ID. `enabled: false` removes that provider from automatic fallback; a remote `host:<provider>` ID also inherits a disabled base provider setting.

### What each setting does

| Setting                         | Verified behavior                                                                                                                                                      |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultProvider`               | Selects a new Main segment when no explicit provider or persisted segment wins.                                                                                        |
| `defaultModel`                  | Applies to the selected default provider. A per-provider `defaultModel` takes precedence; remote adapters can inherit the base provider's model.                       |
| `defaultReasoningLevel`         | Stored and edited in Settings. The current segment builder does not copy this saved value into per-turn execution options, so do not assume it changes a live segment. |
| `pinnedModels`                  | Stores favorite provider/model pairs for the model picker. Sanitization removes empty providers and duplicate pairs.                                                   |
| `providers.<id>.enabled`        | Enables fallback selection and filters automatic routing rules.                                                                                                        |
| `providers.<id>.defaultModel`   | Supplies a provider-specific model when a new segment starts.                                                                                                          |
| `providers.<id>.baseUrl`        | Stored and returned in provider status. Native agent adapters do not read this field to construct a vendor client.                                                     |
| `providers.<id>.apiKeyEnv`      | Must name an environment variable. Native agent adapters do not use this field to log in; decision providers use their own `triage.apiKeyEnv` and provider defaults.   |
| `runtime.defaultPermissionMode` | Supplies the adapter's default permission mode. A per-turn execution option can override it.                                                                           |

The model ID in the example is a configuration value, not a verified catalog entry. Use `fk` model discovery or the vendor CLI to confirm an ID available in your installation.

## Shared execution behavior

### Instructions, skills, and hydration

Adapters receive static system instructions and volatile hydration separately where their harness supports that split. Append is the default instruction mode; `replace` substitutes instructions where the harness supports replacement. The first turn can include goal, active threads, triggering messages, context references, recent history, and extension hydration notes.

Native skills are passed as directories or portable `SKILL.md` descriptors. Claude Code, Codex, Antigravity, Pi, and OpenCode materialize or register them in their own format. ACP receives no Pitchfork skills in its standard session parameters.

### MCP tool exposure

Pitchfork gives each normal segment a scoped MCP server binding. Core eager-tool lists differ for supervisors and workers. Adapters then map that binding to the vendor mechanism:

- Claude Code receives a temporary per-turn MCP config with `--strict-mcp-config`.
- Codex receives a remote MCP server entry and a bearer-token environment name.
- Antigravity loads a private plugin whose MCP tools are lazy by default; configured tools can be marked eager.
- Pi's bridge registers deferred MCP exposure and changes configured tools to direct exposure.
- OpenCode receives a remote MCP entry in generated per-segment configuration.
- ACP receives an HTTP MCP server entry during `session/new` and `session/load`.

Read-only reflection removes MCP, skills, and other external context where the runtime requires it. Tool-free reflection is fail-closed: an adapter must guarantee the boundary through its capability flag and implementation.

### Streaming and recovery

Adapters translate native output into canonical events such as `text_delta`, `thinking_delta`, `tool_call`, `tool_result`, `usage`, `context_window`, `interaction_requested`, and `turn_completed`. The shared line reader defaults to a 16 MiB line buffer and a 4 KiB stderr buffer. It drops an oversized line instead of allowing one malformed frame to exhaust memory.

Managed child processes run in their own POSIX process group where supported. Shutdown can signal the whole group and escalate to `SIGKILL` after a grace period. Auth, rate-limit, stale-session, and transport errors are classified so the runtime can retry only transient failures.

### Existing native transcripts

`NativeExternalSessionResolver` reads three read-only URI forms:

- `external:jsonl:<absolute-path>`
- `external:pi:<absolute-path>`
- `external:codex:<absolute-path>`

It accepts Pi message records and generic role/text records, skips malformed JSON lines, and emits normalized user or assistant messages. Reads start at sequence 1 by default and return at most 100 events unless `fromSeq` or `limit` is supplied. A missing file raises an error.

## Remote providers

`fk-runner` can host supported local adapters on another machine (`pi`, `codex`, `antigravity`, and `opencode`). Pitchfork's NDJSON frame protocol carries unary requests, streamed events, stream end markers, and disconnects over stdio, an SSH pipe, or a WebSocket. The native adapter runs on the remote host without forwarding a reduced prompt through a replacement model; `claude-code` and ACP adapters must run locally on the daemon host.

Configure an SSH host in `settings.json` with `sshTarget`, a provider list, and optional `runnerBin`:

```json
{
  "sshHosts": {
    "build-box": {
      "sshTarget": "<ssh-target>",
      "providers": ["codex", "pi"],
      "runnerBin": "fk-runner"
    }
  }
}
```

The daemon then registers IDs such as `build-box:codex` and `build-box:pi`. The SSH spec uses `ssh -T -o BatchMode=yes <ssh-target> fk-runner --provider <provider>`. Remote calls default to a 30-second unary timeout. If the transport disconnects, pending calls fail and active streams receive an error followed by an interrupted completion.

See [Operations](operations.md) and [Remote hosts](remote-hosts.md) for connection setup and host management.

## Decision model providers

The built-in `triage` extension registers seven decision providers through `createBuiltInDecisionProviders()`:

| ID                  | Default model           | Transport and default endpoint                                 | Default credential variable |
| ------------------- | ----------------------- | -------------------------------------------------------------- | --------------------------- |
| `llmgw`             | `jev-1.14`              | Native `/v1/systemone`; `http://127.0.0.1:4000/v1/systemone`   | No fixed default            |
| `openai-compatible` | `decision`              | `/v1/chat/completions`; endpoint required                      | `OPENAI_API_KEY`            |
| `ollama`            | `llama3.2`              | Native `/api/chat`; `http://127.0.0.1:11434`                   | None                        |
| `openai`            | `gpt-5-mini`            | Chat Completions; `https://api.openai.com`                     | `OPENAI_API_KEY`            |
| `anthropic`         | `claude-haiku-4-5`      | Messages API; `https://api.anthropic.com`                      | `ANTHROPIC_API_KEY`         |
| `gemini`            | `gemini-2.5-flash-lite` | `generateContent`; `https://generativelanguage.googleapis.com` | `GEMINI_API_KEY`            |
| `heuristic`         | `heuristic`             | Deterministic local keyword scoring; no network                | None                        |

All seven support batched questions. The first six advertise JSON-schema support; `heuristic` does not. `llmgw`, `openai-compatible`, and `ollama` advertise local use. OpenAI and Anthropic do not.

### Protocol details

- `llmgw` calls native SystemOne first. It uses chat-completions fallback only when `fallbackEndpoint` and `fallbackModel` are configured. The fallback does not inherit the primary model or credentials.
- `openai-compatible` normalizes an endpoint to `/v1/chat/completions` and requires a model.
- `openai` uses Chat Completions with a bearer key and JSON response format.
- `ollama` disables streaming and thinking, requests JSON format, and uses temperature 0.
- `anthropic` calls `/v1/messages` with `x-api-key` and API version `2023-06-01`.
- `gemini` calls `/v1beta/models/<model>:generateContent` with `x-goog-api-key` and JSON response MIME type.
- `heuristic` returns degraded answers from token overlap. It always reports health as ready and does not provide JSON-schema answers.

Decision answers are validated by question type. Choice answers must name a supplied criterion and include confidence and probabilities in the unit interval. Score answers must stay within the supplied range. JSON answers are checked against the requested object or array shape.

### Configure triage

Triage starts disabled with `enabled: false`, `mode: "off"`, and provider `jev`, which is a legacy alias for `llmgw`.

```json
{
  "triage": {
    "enabled": true,
    "mode": "tag_only",
    "provider": "openai-compatible",
    "protocol": "chat",
    "endpoint": "https://openrouter.ai/api/v1/chat/completions",
    "model": "decision",
    "apiKeyEnv": "OPENROUTER_API_KEY",
    "minConfidence": 0.85
  }
}
```

Use `mode: "tag_only"` to classify without automatic forking. Use `mode: "auto_fork"` to allow pre-dispatch forking when confidence and message-length checks pass. `apiKeyEnv` stores an environment variable name, never a raw key.

For the legacy `opencode` decision alias, `OPENCODE_DECISION_ENDPOINT` wins over `OPENCODE_BASE_URL`, then the public default. For legacy `jev`, `JEV_DECISION_ENDPOINT` wins over `JEV_BASE_URL`, then the local SystemOne default. `openai-compatible` has no implicit endpoint.

### Inspect and test

With daemon authentication, these private routes list and test providers:

- `GET /ext/triage/decision-providers`
- `POST /ext/triage/decision-providers/test` with optional `{ "providerId": "<id>" }`

The test route accepts no endpoint, credential, or nested override fields. Testing a different provider uses that provider's defaults rather than the active provider's credentials. Health errors are sanitized to prevent URL or secret disclosure.

Extensions can register another decision provider with `api.registerDecisionProvider()`. Duplicate IDs fail closed. Custom config supports `endpoint`, `model`, `apiKeyEnv`, `fallbackProviderId`, `fallbackEndpoint`, `fallbackModel`, and an `extra` record. See [Extensions](extensions.md) for the `decision:register` capability.

The Settings enum currently exposes only `opencode`, `jev`, `openrouter`, and `openai-compatible`. The resolved triage runtime also accepts a registered built-in ID outside that enum, but the validated Settings picker will not offer the other three IDs.

## Automatic agent routing

The built-in `routing` extension chooses a provider, model, or host for non-interactive forks. It stores rules in its own SQLite database and evaluates enabled rules by ascending priority, then creation time.

```sh
fk routing add reviewers --role reviewer --provider codex --priority 20
fk routing add local-workers --role worker --wiki /projects/ --provider pi --priority 50
fk routing list
fk routing toggle <id>
fk routing delete <id>
```

A rule can match role (`any`, `supervisor`, `worker`, or `reviewer`), a Wiki path prefix, and a title/goal pattern. A slash-delimited pattern is a case-insensitive regular expression; another pattern is a lowercase substring. Interactive forks bypass the hook.

Explicit request values win. If a different provider was explicitly requested or the rule's provider is disabled, rule evaluation stops without overriding the request. A model is applied only when none was explicitly requested and the provider conditions pass. A host is applied only when no host was requested. The first matching rule supplies the overrides; rules do not stack.

The supervisor-only MCP tools are `routing_list`, `routing_set`, and `routing_delete`.

## Pooled provider accounts

The `account-pool` extension adds environment profiles for a provider ID and can rotate them after a rate-limit failure.

```sh
fk accounts add primary codex OPENAI_API_KEY="<environment-value>" --priority 10
fk accounts add backup codex OPENAI_API_KEY="<environment-value>" --priority 20
fk accounts list
fk accounts reset primary
fk accounts remove backup
```

The command stores raw environment values in `<dataDir>/accounts-env.json` with mode `0600`. `accounts_list` and the UI show account health and environment key names, not values. Account IDs are normalized to lowercase letters, numbers, underscores, and hyphens.

Before dispatch, the pool picks an enabled account whose cooldown has expired. It sorts by priority, failure count, then ID. A failed turn with error category `rate_limit` puts the used account into a five-minute cooldown, increments its failure count, and retries once after 250 ms with the next healthy account. Other failure categories do not trigger this rotation.

See [Extensions](extensions.md) for extension capability and approval rules.

## Implement and troubleshoot providers

| File                                          | Responsibility                                                                                   |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `packages/providers/src/helpers.ts`           | Prompt hydration, CLI probes, line parsing, queues, error classification, and managed processes. |
| `packages/providers/src/external-sessions.ts` | Read-only native transcript normalization.                                                       |
| `packages/providers/src/frame-transport.ts`   | Transport-neutral remote provider RPC and streaming.                                             |
| `packages/providers/src/stdio-adapter.ts`     | Stdio and SSH provider specs.                                                                    |
| `packages/cli/src/extensions/routing.ts`      | Fork routing rules and CLI.                                                                      |
| `packages/cli/src/extensions/account-pool.ts` | Credential profiles and rate-limit failover.                                                     |
| `packages/cli/src/extensions/triage.ts`       | Decision triage, endpoint resolution, auth, and health routes.                                   |
| `packages/runtime/src/decision-providers.ts`  | Seven decision implementations and provider registry.                                            |
| `packages/core/src/provider.ts`               | Adapter, execution, event, and capability contracts.                                             |
| `packages/core/src/settings.ts`               | Provider, model, reasoning, and pinned-model settings contracts.                                 |

Start troubleshooting with the provider's dedicated page. Check the binary and authentication first, then inspect the selected model and reasoning level, followed by native process output. A healthy binary does not always prove that login succeeded; Claude Code health makes this limitation explicit. Provider failure must not approve a pending permission or silently complete a turn.
