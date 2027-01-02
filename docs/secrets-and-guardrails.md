# Secrets and Guardrails

Pitchfork keeps credentials away from agents by default and lets you add policy checks before a tool call or landing runs. This page covers the `secrets` built-in, the `pact` policy guard, and the extension approval rules that gate both.

## Secrets

The `secrets` built-in (`packages/cli/src/extensions/secrets.ts`) collects credentials into dotenv files or worker environments without exposing values to agents.

- Agents see names and status only. `secrets_list` (supervisor only) returns names, descriptions, `configured`, `status`, `envFile`, `injectThreads`, and `updatedAt` — never values.
- Humans provide values through the Secrets view or `fk secrets`. Values land in `<dataDir>/vault.json` or a dotenv file, then inject into worker environments on fork (`thread.before_fork`) and hydration (`hydration.extend`).
- The Secrets view offers a `provide` action with a secret-kind field. Requests arrive as `secret` attention items via `ask_human(kind: "secret")` or `POST /api/v1/attention/:id/secret`.
- The built-in reconciles dotenv files, preserving unrelated lines and updating only the requested key.

Extensions that need a credential declare the `secrets:request` capability in `pitchfork.json`. Creating a `secret` attention item also requires it. See [Extensions](extensions.md) for the capability list.

## Pact policy

The `pact` built-in (`packages/cli/src/extensions/pact.ts`) adds an optional policy observer and guard via blood-pact. Settings live in `packages/core/src/settings.ts` as `PactSettings`:

| Setting  | Values                       | Default |
| -------- | ---------------------------- | ------- |
| `mode`   | `off`, `shadow`, `enforce`   | `off`   |
| `engine` | `auto`, `blood-pact`, `node` | `auto`  |

- `off`: Pact does nothing. Hooks return early and no policy loads.
- `shadow`: Pact observes and records, but never alters or blocks live turns, tool calls, or `thread_land`. Use shadow first to see what would be caught.
- `enforce`: Pact rejects blocked MCP calls via `tool.before_call` and `thread.before_land`, and injects `PITCHFORK_PACT_*` hook env vars (consumed by `AntigravityProviderAdapter` for `blood-pact` `PreToolUse` hooks).

Operator overrides use `PACT_BIN`, `PACT_STATE_DIR`, and `PACT_MODULE_PATH` (or `pact.binaryPath`, `pact.stateDir`, `pact.modulePath` in `settings.json`).

Check live state with `fk pact` or the `pact_status` tool (supervisor only). It reports mode, engine, policy lint status, receipt counts, nag rate, recent caught events, friction relaxation candidates, pending unbolt graduation proposals, and context byte savings. The `GET /ext/pact/status` route returns the same data. The Pact view (`main`) shows mode, engine, and policy commit.

Engines: `auto` picks the best available engine, `blood-pact` uses the blood-pact binary, and `node` uses the in-process Node implementation. Supporting modules `pact-adapter.ts`, `pact-blood.ts`, `pact-mapping.ts`, and `pact-unbolt.ts` handle adapter wiring, the blood-pact engine, tool mapping, and unbolt graduation.

## Approval and capability escalation

External extensions install fail-closed. `fk ext install` without `--approve` leaves the extension unapproved, and the host refuses to import its code. Approval records the exact capabilities in the manifest. If an update adds a capability, enablement and loading pause with HTTP `409 Conflict` until you re-approve with `fk ext approve <id>`, `POST /api/v1/extensions/:id/approve`, or **Settings → Extensions** on Desktop.

Treat this as the main guardrail for third-party code: review the manifest, approve only what the extension needs, and re-check on every update. See [Extensions](extensions.md) and [Built-in Extensions](builtin-extensions.md).

## Tool scoping

`supervisorOnly` is a second guardrail. Supervisor-only tools (forking, landing, secrets, backups, hosts, MCP server management) do not appear to Workers. Workers see only tools marked `supervisorOnly: false`. See [MCP and Tools](mcp-and-tools.md).

## Automations tokens

Scripts run with a short-lived, capability-scoped `PITCHFORK_MCP_TOKEN` plus `PITCHFORK_MCP_URL`, `PITCHFORK_SOCKET`, and `PITCHFORK_STATE_FILE`. The daemon revokes the token immediately on exit. Do not write the token to disk or pass it to other processes. See [Automations](automations.md).

## Next steps

- Approve extensions safely: [Extensions](extensions.md)
- Scope tools by role: [MCP and Tools](mcp-and-tools.md)
- Manage credentials: [Built-in Extensions](builtin-extensions.md)
