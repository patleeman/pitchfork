# Providers

Pitchfork separates two jobs. **Agent providers** run coding agents
inside Worker worktrees. **Decision model providers** classify turns,
route topics, check wake deltas, and backstop the Attention Queue.

## Agent providers

Native adapters live in `packages/providers/src/`:

| Provider      | Adapter          | Notes                                          |
| ------------- | ---------------- | ---------------------------------------------- |
| `codex`       | `codex.ts`       | Codex CLI sessions.                            |
| `pi`          | `pi.ts`          | Pi harness with deferred tool exposure.        |
| `opencode`    | `opencode.ts`    | OpenCode CLI sessions.                         |
| `claude-code` | `claude-code.ts` | Native Claude Code CLI sessions.               |
| `antigravity` | `antigravity.ts` | Antigravity sessions with eager tool exposure. |
| `acp`         | `acp.ts`         | Generic Agent Client Protocol (ACP) adapter.   |

Pick a provider with `--provider <p>` on `fk -p`, or set the default
in Settings. Enable or disable providers per data directory.

## Three-tier model ladder

Pitchfork recommends matching model cost to the role:

1. **Main supervisor:** high-reasoning model for judgment, delegation,
   and final verification.
2. **Scoped supervisors:** balanced model for decomposing parallel
   slices and running checks.
3. **Leaf workers and fast spot-checks:** fast or local model (such as
   Qwen or a fast cloud tier) for scoped edits, searches, and low-risk
   checks.

Escalate public contracts, schemas, or risky diffs to an independent
tier-3 `reviewer` (prefer cross-family when available).

## Remote runners

`fk-runner` runs a provider on another host and connects to `fkd` over
WebSocket:

```sh
fk-runner --connect "ws://<host>:4790/hosts/ws" --host worker-a --provider codex
```

The runner reconnects after disconnects. Pass `--once` for a single
connection, or stop it with `SIGINT` or `SIGTERM`. For on-demand SSH,
configure an `sshHosts` entry with `sshTarget`, `providers`, and an
optional `runnerBin`. Without `--connect`, `fk-runner` speaks stdio.
See [Operations](operations.md).

## Decision model providers

Extensions register custom decision providers through
`api.registerDecisionProvider()`. The registry lives in
`packages/runtime/src/decision-providers.ts`.

The built-in `triage` extension registers 7 built-in providers:

| ID                  | Backend                                                             |
| ------------------- | ------------------------------------------------------------------- |
| `llmgw`             | Native `/v1/systemone` fast path with chat-completions fallback.    |
| `openai-compatible` | Generic `/v1/chat/completions` (OpenRouter, OpenCode, `llama.cpp`). |
| `ollama`            | Local Ollama server.                                                |
| `openai`            | Native OpenAI API.                                                  |
| `anthropic`         | Native Anthropic Messages API.                                      |
| `gemini`            | Native Gemini `generateContent` API.                                |
| `heuristic`         | Deterministic local zero-network fallback.                          |

Triage is disabled by default (`enabled: false`, `mode: "off"`) until
you opt in. Store API keys as environment variable names (`apiKeyEnv`),
never as raw secrets in `settings.json`.

Inspect and test providers over HTTP (auth required):

- `GET /ext/triage/decision-providers` — list registered providers and
  the active ID.
- `POST /ext/triage/decision-providers/test` — health-check `{ providerId? }`
  without exposing persisted credentials.

Legacy aliases (`jev` → `llmgw`; `opencode` / `openrouter` →
`openai-compatible`) still map cleanly.

## Safety

Every MCP tool declares `supervisorOnly` explicitly. Duplicate decision
provider IDs fail closed. Provider failure never auto-approves a
pending request. See [Architecture](architecture.md) and
[Extensions](extensions.md).
