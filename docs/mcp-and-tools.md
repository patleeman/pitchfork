# MCP and Tools

Pitchfork exposes tools to agents through MCP. Core tools live in `packages/runtime/src/mcp.ts`. Built-in extensions add more tools through `api.registerTool`. External MCP servers federate through the `mcp` built-in. This page lists every tool, its scope, and how eager loading works.

## How tools reach agents

Each harness connects to the daemon MCP server. The daemon lists only tools the caller's role may use. A tool with `supervisorOnly: true` appears only for supervisor claims. A tool with `supervisorOnly: false` appears for workers and reviewers too.

Eager loading skips a lazy schema-read round trip. Harnesses set tools to eager so Main and Workers can act on the first turn. Everything not in an eager list still works; it loads on demand.

## Core MCP tools

`packages/runtime/src/mcp.ts` registers 15 core tools. Eight are worker-accessible (`supervisorOnly: false`); seven are supervisor-only.

| Tool             | Scope           | What it does                                       |
| ---------------- | --------------- | -------------------------------------------------- |
| `ledger_read`    | All roles       | Read ledger entries by anchor or range             |
| `ledger_search`  | All roles       | Search ledger text                                 |
| `thread_read`    | All roles       | Inspect a Branch, Worker, or external session      |
| `wiki_tree`      | All roles       | List the Tree Wiki structure                       |
| `wiki_read`      | All roles       | Read a wiki node, optionally with ancestors        |
| `thread_peers`   | All roles       | List sibling and subtree peer Workers              |
| `thread_send`    | All roles       | Send a queued or steering message to a peer Worker |
| `thread_fork`    | Supervisor only | Fork a Branch or Worker                            |
| `thread_list`    | Supervisor only | List threads                                       |
| `thread_steer`   | Supervisor only | Steer a running turn                               |
| `thread_wait`    | Supervisor only | Wait for a turn or thread state                    |
| `thread_land`    | Supervisor only | Land a Worker into the trunk                       |
| `thread_discard` | Supervisor only | Discard a Branch or Worker                         |
| `wiki_propose`   | Supervisor only | Propose a wiki change                              |
| `ask_human`      | Supervisor only | Ask the human a decision question                  |

## Eager loading

Supervisor eager tools (`CORE_SUPERVISOR_EAGER_MCP_TOOLS`, 11): `thread_fork`, `thread_read`, `thread_land`, `thread_steer`, `thread_discard`, `thread_list`, `wiki_read`, `wiki_propose`, `topics_upsert`, `topics_close`, `ask_human`.

Worker eager tools (`CORE_WORKER_EAGER_MCP_TOOLS`, 8): `wiki_read`, `thread_read`, `thread_peers`, `thread_send`, `pages_read`, `pages_create`, `pages_edit`, `board_post`.

The worker list keeps local models under their active-tool target alongside native built-in tools. Two supervisor eager tools (`topics_upsert`, `topics_close`) and four worker eager tools (`pages_read`, `pages_create`, `pages_edit`, `board_post`) come from built-in extensions, not the core registry. All other tools load lazily.

## Built-in extension tools

Built-ins register tools in `packages/cli/src/extensions/`. The full catalog is in [Built-in Extensions](builtin-extensions.md). Key groups:

- **Pages:** `pages_list`, `pages_read`, `pages_create`, `pages_edit`, `pages_archive`, `pages_comments`, `pages_comment_add`, `pages_comment_update`, `pages_comment_delete`, `pages_comment_reply`, `pages_comment_resolve`, `pages_pin`, `pages_sync`, `pages_revisions`, `pages_diff`, `pages_restore`, `pages_send_to_agent` — all `supervisorOnly: false`, generated from `packages/cli/src/pages-api.ts`.
- **Topics:** `topics_list` (`supervisorOnly: false`), `topics_upsert`, `topics_update`, `topics_close`, `topics_merge` (supervisor only).
- **Comms board:** `board_post`, `board_read` (`supervisorOnly: false`).
- **Designs:** `designs_list`, `designs_read`, `designs_board_update`, `designs_create`, `designs_write_screen`, `designs_comments`, `designs_comment_reply`, `designs_comment_resolve` (`supervisorOnly: false`).
- **Workbench and browser:** `workbench_state`, `workbench_open`, `workbench_focus`, `browser_state`, `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_eval`, `browser_screenshot`, `designs_screenshot` (`supervisorOnly: false`).
- **Supervisor-only management tools:** `accounts_list`, `backup_run`, `backup_list`, `backup_config`, `backup_verify`, `concurrency_config`, `retries_config`, `routing_list`, `routing_set`, `routing_delete`, `hosts_list`, `host_exec`, `host_sync`, `tailscale_status`, `notify_send`, `pact_status`, `secrets_list`, `usage_summary`, `usage_config`, `schedule_message`, `drafts_save`, `automation_create`, `automation_list`, `automation_get`, `automation_update`, `automation_delete`, `automation_run`, `automation_runs`, `wiki_usage`, `wiki_cull_list`, `wiki_cull_run`, `wiki_cull_apply`, `wiki_cull_dismiss`, `monologue_status`, `monologue_dispatch`, `monologue_escalate_to_main`, `monologue_settle`, `monologue_run`, `monologue_resume`, `skills_import`, `mcp_servers_list`, `mcp_servers_add`, `mcp_servers_sync`, `mcp_servers_remove`, and `workspaces_list`. Exceptions: `settings_read` and `settings_set` are `supervisorOnly: false`, as are `skills_list` and `git_status`, `git_diff`, `git_pr_status`.

## External MCP servers

The `mcp` built-in (`packages/cli/src/extensions/mcp-bridge.ts`) federates external HTTP or stdio MCP servers. Register a server once; its tools appear to every harness.

Management tools (supervisor only):

| Tool                 | Purpose                                                                  |
| -------------------- | ------------------------------------------------------------------------ |
| `mcp_servers_list`   | List federated servers and their proxied tool names                      |
| `mcp_servers_add`    | Register an HTTP or stdio server and expose its tools (`<name>__<tool>`) |
| `mcp_servers_sync`   | Re-sync tool definitions from one or all servers                         |
| `mcp_servers_remove` | Unregister and disconnect a server by ID or name                         |

Upstream tools are namespaced as `<server>__<tool>` with non-alphanumeric characters replaced by `_`. Each proxied tool is `supervisorOnly` unless the server's `access` is set to `all`. Removing a server unregisters its proxied tools and stops its stdio session.

## Calling tools

Call a tool through the daemon from a script or CLI:

```sh
fk mcp call <tool> --input '<json>'
```

Automations scripts receive `PITCHFORK_MCP_URL` and a scoped `PITCHFORK_MCP_TOKEN` revoked on exit. See [Automations](automations.md).

## Next steps

- Build tools: [Extensions](extensions.md)
- Every built-in: [Built-in Extensions](builtin-extensions.md)
- Guard tool calls: [Secrets and Guardrails](secrets-and-guardrails.md)
