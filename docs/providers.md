# Providers

Pitchfork runs agents through providers. A provider starts a coding
agent in a Worker worktree. A separate decision provider classifies
turns and routes work. Keep the two jobs apart.

## Agent providers

Native adapters live in `packages/providers/src/`:

| Provider      | Adapter          | Notes                                   |
| ------------- | ---------------- | --------------------------------------- |
| `codex`       | `codex.ts`       | Codex CLI sessions.                     |
| `pi`          | `pi.ts`          | Pi harness with deferred tool exposure. |
| `opencode`    | `opencode.ts`    | OpenCode CLI sessions.                  |
| `antigravity` | `antigravity.ts` | Antigravity sessions with eager tools.  |

> **Rolling out.** The v0.1 target adds a native `claude-code`
> adapter and a generic ACP adapter. Until they land, use the four
> adapters above.

Pick a provider with `--provider <p>` on `fk -p`, or set it in
Settings. Enable or disable providers per data directory. The daemon
picks the first enabled provider when no default is set.

## ACP registry

ACP (Agent Client Protocol) is an open protocol for coding agents.
The v0.1 target adds one generic ACP adapter plus a registry of
published agents. The registry lists agents by search, with a short
tested preset list on top. Custom local ACP commands plug in through
the same adapter.

> **Rolling out.** The ACP adapter is not in the current build.
> Do not document a registry entry as installed until it appears in
> Settings.

## Remote runners

`fk-runner` runs a provider on another host. Connect it over
WebSocket to `fkd`:

```sh
fk-runner --connect "ws://<host>:4790/hosts/ws" --host worker-a --provider codex
```

The runner reconnects after disconnects. Use `--once` for one
connection, or stop it with `SIGINT` or `SIGTERM`. For on-demand SSH,
configure an `sshHosts` entry with `sshTarget`, `providers`, and an
optional `runnerBin`. The runner uses stdio when launched without
`--connect`. See [Operations](operations.md).

## Decision model providers

Decision providers classify turns, route work, and check wake deltas.
They do not run coding tasks.

Live today, `packages/cli/src/extensions/triage.ts` uses a closed set
of four providers: `opencode`, `jev`, `openrouter`, and
`openai-compatible`. `jev` uses a SystemOne endpoint such as
`http://127.0.0.1:4000/v1/systemone`. `openai-compatible` uses a
`/v1/chat/completions` endpoint.

> **Rolling out.** The v0.1 target replaces the closed set with a
> pluggable `DecisionModelProvider` registry via
> `api.registerDecisionProvider()`. Built-ins become:
>
> - `none`: deterministic local fallback, zero network calls.
> - `llmgw-systemone`: native SystemOne, optional fallback route.
> - `openai-compatible`: presets for Ollama, `llama.cpp`, OpenAI,
>   OpenRouter, and OpenCode.
> - `anthropic`: native Messages API, e.g. Claude Haiku.
> - `gemini`: native `generateContent`, e.g. Gemini Flash-Lite.
>
> The default stays `none` until a user opts in. Store API keys as
> environment variable names only, never raw secrets in settings.

Test a decision provider with `POST /api/v1/triage/test` today. The
v0.1 target adds `GET /api/v1/decision/providers` and
`POST /api/v1/decision/test`.

## Safety

Every MCP tool declares `supervisorOnly` explicitly. Provider reload
must unregister old providers before registering new ones. A provider
failure must not approve a pending request. See
[Architecture](architecture.md) and [Extensions](extensions.md).
