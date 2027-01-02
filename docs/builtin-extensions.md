# Built-in extensions

The daemon loads 32 built-in extensions from `packages/cli/src/extensions/builtins.ts` before any local extension (31 unconditional plus conditional `createBuiltinProvidersExtension`). They are always available and cannot be uninstalled. This page catalogs every built-in by group, with its verified `id`, purpose, MCP tools, CLI commands, and key runtime surfaces.

Registration order matters in two places: `account-pool` registers before `provider-retry` so account failover runs before backoff retry, and `hosts` registers last with its host tracker. File names differ from ids where noted: `git` is `git-tools.ts`, `mcp` is `mcp-bridge.ts`, `settings` is `settings-ext.ts`.

## Providers and routing (5)

- **`providers`** — Built-in coding harness adapters, ACP Registry browser, and managed CLI updater (registered conditionally when daemon provider deps are wired).
  - **MCP:** None · **CLI:** `fk providers` (`list`, `browse`, `install`, `update`)
  - **Surfaces:** Registers native and detected ACP provider adapters via `api.registerProvider`; provider catalog view.

- **`account-pool`** — Pool multiple provider accounts and rotate automatically on rate limits.
  - **MCP:** `accounts_list` (supervisor only) · **CLI:** `fk accounts`
  - **Surfaces:** Hooks `turn.before_dispatch`, `turn.after_finish`; Tier-A view `main` with `reset_cooldown` and `delete` actions.
- **`provider-retry`** — Retry turns after transient provider failures and rate-limit windows.
  - **MCP:** `retries_config` (supervisor only) · **CLI:** `fk retries`
  - **Surfaces:** Hook `turn.after_finish`; view `main`.
- **`routing`** — Automatic provider, model, and host routing rules for forked workers.
  - **MCP:** `routing_list`, `routing_set`, `routing_delete` (supervisor only) · **CLI:** `fk routing`
  - **Surfaces:** Hook `thread.before_fork`; view `routing`.
- **`concurrency-limit`** — Limit concurrently running workers globally, per host, per provider, or per model pattern.
  - **MCP:** `concurrency_config` (supervisor only) · **CLI:** `fk concurrency`
  - **Surfaces:** Hooks `turn.before_dispatch`, `thread.after_seal`; view `main`.

## Work (7)

- **`tasks`** — Per-owner composer send-next message queue with hold, reorder, grouping, and auto-advance. Not a global task pool.
  - **MCP:** None · **CLI:** `fk tasks`
  - **Surfaces:** View `queue`.
- **`topics`** — Track ongoing human workstreams, parked follow-ups, and sidecar ledger tags.
  - **MCP:** `topics_list` (all roles); `topics_upsert`, `topics_update`, `topics_close`, `topics_merge` (supervisor only) · **CLI:** `fk topics`
  - **Surfaces:** Hooks `thread.before_fork`, `thread.after_seal`.
- **`pages`** — Versioned Markdown pages and anchored comments.
  - **MCP:** 9 tools, all `supervisorOnly: false`: `pages_list`, `pages_read`, `pages_create`, `pages_edit`, `pages_archive`, `pages_comments`, `pages_comment_add`, `pages_comment_reply`, `pages_comment_resolve`.
  - **Surfaces:** Syncs the pages store on start and stop.
- **`designs`** — Git-backed visual design boards, HTML screens, and pinned review comments.
  - **MCP:** 8 tools, all `supervisorOnly: false`: `designs_list`, `designs_read`, `designs_board_update`, `designs_create`, `designs_write_screen`, `designs_comments`, `designs_comment_reply`, `designs_comment_resolve`.
  - **Surfaces:** `GET /ext/designs/*` serves design assets.
- **`workbench`** — Live Desktop Workbench viewport awareness, tab control, built-in Browser automation, and Design screenshot RPC.
  - **MCP:** 11 tools, all `supervisorOnly: false`: `workbench_state`, `workbench_open`, `workbench_focus`, `browser_state`, `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_eval`, `browser_screenshot`, `designs_screenshot`.
  - **Surfaces:** Desktop bridge; no HTTP routes.
- **`git`** — Inspect git status, diffs, and GitHub PR checks for active worktrees and repositories.
  - **MCP:** `git_status`, `git_diff`, `git_pr_status` (all roles) · **CLI:** `fk git`
  - **Surfaces:** View `main`; action `thread_state`.
- **`workspaces`** — Provision private per-worker folders, archive landed artifacts to blobs, and reap folders on land or discard.
  - **MCP:** `workspaces_list` (supervisor only) · **CLI:** `fk workspaces`
  - **Surfaces:** Hooks `thread.before_fork`, `hydration.extend`, `thread.before_land`, `thread.after_seal`.

## Knowledge (4)

- **`skills`** — Browse `/skills/*` wiki nodes and vet-import `SKILL.md` files as wiki proposals.
  - **MCP:** `skills_list` (all roles), `skills_import` (supervisor only) · **CLI:** `fk skills`
  - **Surfaces:** View `main`.
- **`onboarding`** — Discover existing harnesses, skills, memories, and repos to bootstrap your Tree Wiki.
  - **MCP:** `onboard_scan`, `onboard_status`, `onboard_guided`, `onboard_read_artifact`, `onboard_import_skill`, `onboard_mine_sessions`, `onboard_learn` · **CLI:** `fk onboard`
  - **Surfaces:** Hook `hydration.extend`; view `onboarding`.
- **`ledger-summaries`** — Cache plain-English bullet-point ledger summaries in SQLite, refined asynchronously via the configured chat LLM route.
  - **MCP:** None · **CLI:** None
  - **Surfaces:** Background service; no view.
- **`pact`** — Optional shadow or enforcing policy observer and guard via blood-pact.
  - **MCP:** `pact_status` (supervisor only) · **CLI:** `fk pact`
  - **Surfaces:** `GET /ext/pact/status`; hooks `tool.before_call`, `thread.before_land`, `hydration.extend`, `turn.before_dispatch`. See [Secrets and Guardrails](secrets-and-guardrails.md).

## Scheduling and messages (5)

- **`automations`** — Scheduled scripts and agent prompts.
  - **MCP:** 7 tools, all supervisor only: `automation_create`, `automation_list`, `automation_get`, `automation_update`, `automation_delete`, `automation_run`, `automation_runs` · **CLI:** `fk automations`
  - **Surfaces:** View `automations`; scripts get a short-lived `PITCHFORK_MCP_TOKEN` revoked on exit. See [Automations](automations.md).
- **`scheduled-send`** — Schedule delayed messages on Main, Branches, or Workers and store reusable drafts.
  - **MCP:** `schedule_message`, `drafts_save` (supervisor only) · **CLI:** `fk scheduled`
  - **Surfaces:** View `main`; background service.
- **`comms`** — Subtree-scoped shared message board with `@thread` mention wakeups for collaborating workers.
  - **MCP:** `board_post`, `board_read` (all roles) · **CLI:** `fk comms`
  - **Surfaces:** View `main`.
- **`push-notifications`** — Single merged push layer: direct HTTP/2 APNs, ntfy, Pushover, webhooks, command, quiet hours, and cooldown.
  - **MCP:** `notify_send` (supervisor only) · **CLI:** `fk notify`
  - **Surfaces:** View `main`; background service.
- **`monologue`** — Periodic background supervisor hydrated from Main's ledger head that maintains `/monologue/`, sharpens the Field Manual, checks delegated projects, and hands off quiet updates via `monologue_escalate_to_main`.
  - **MCP:** `monologue_status` (all roles); `monologue_dispatch`, `monologue_escalate_to_main`, `monologue_settle`, `monologue_run`, `monologue_resume` (supervisor only) · **CLI:** None
  - **Surfaces:** No view. See [Monologue](monologue.md).

## Connectivity (3)

- **`hosts`** — Inspect, health-check, and run shell commands on connected remote `fk-runner` hosts (WebSocket and SSH).
  - **MCP:** `hosts_list`, `host_exec`, `host_sync` (supervisor only) · **CLI:** `fk hosts`
  - **Surfaces:** View `hosts`; background service. See [Remote Hosts](remote-hosts.md).
- **`tailscale`** — Expose Pitchfork API privately over Tailscale HTTPS.
  - **MCP:** `tailscale_status` (supervisor only) · **CLI:** `fk tailscale`
  - **Surfaces:** View `main` with `enable` and `disable` actions.
- **`mcp`** — Register external HTTP or stdio MCP servers once and proxy tools across every harness.
  - **MCP:** `mcp_servers_list`, `mcp_servers_add`, `mcp_servers_sync`, `mcp_servers_remove` (supervisor only) plus proxied `<server>__<tool>` tools · **CLI:** `fk mcp-servers`
  - **Surfaces:** View `mcp`. See [MCP and Tools](mcp-and-tools.md).

## Operations (8)

- **`settings`** — Inspect and edit single-file Pitchfork and extension settings with live reload.
  - **MCP:** `settings_read` (all roles), `settings_set` (supervisor only) · **CLI:** None
  - **Surfaces:** `GET /ext/settings/schema`, `GET /ext/settings/resolved`; view `main`.
- **`secrets`** — Collect credentials securely into dotenv files or worker environments without exposing values to agents.
  - **MCP:** `secrets_list` (supervisor only) · **CLI:** `fk secrets`
  - **Surfaces:** Hooks `thread.before_fork`, `hydration.extend`; view `main`. See [Secrets and Guardrails](secrets-and-guardrails.md).
- **`usage`** — Token usage tracking per provider, model, and day with optional budget guardrails.
  - **MCP:** `usage_summary`, `usage_config` (supervisor only) · **CLI:** `fk usage`
  - **Surfaces:** View `usage`.
- **`backup`** — Consistent WAL-safe SQLite, Tree Wiki, and blob backups with optional remote SSH sync.
  - **MCP:** `backup_run`, `backup_list`, `backup_config`, `backup_verify` (supervisor only) · **CLI:** `fk backup`
  - **Surfaces:** View `backup`.
- **`keep-awake`** — Keep the host awake while active Pitchfork turns are running.
  - **MCP:** None · **CLI:** `fk keep-awake`
  - **Surfaces:** View `main` with `toggle` action; background service.
- **`reconciler`** — Real-time thrash circuit breaker, test-gaming guard, waitpoint expiry, and urgent worker-failure debouncing (routes breaker, failure, and hop-cap alerts through Main first with plain-English fallback notices).
  - **MCP:** None · **CLI:** None
  - **Surfaces:** Hook `thread.before_land`; background service. See [Verification](verification.md).
- **`triage`** — Project tagging with continuity, post-hoc tag repair, and turn-level wiki hinting via llmgw SystemOne (`jev-1.14`) with decision fallback.
  - **MCP:** None · **CLI:** None
  - **Surfaces:** Registers 7 decision providers (`llmgw`, `openai-compatible`, `ollama`, `openai`, `anthropic`, `gemini`, `heuristic`); `GET /ext/triage/decision-providers`, `POST /ext/triage/decision-providers/test`.
- **`wiki-cull`** — Track SQLite wiki usage telemetry (reads, mounts, hints) and run a separate supervisor-owned wiki culling agent to inspect files and prepare deletions, merges, trims, and doctrine/domain promotions.
  - **MCP:** `wiki_usage` (all roles); `wiki_cull_list`, `wiki_cull_run`, `wiki_cull_apply`, `wiki_cull_dismiss` (supervisor only) · **CLI:** None
  - **Surfaces:** See [Wiki and Monologue](wiki-and-monologue.md).

## Next steps

- Build your own: [Extensions](extensions.md)
- Tool scoping and eager loading: [MCP and Tools](mcp-and-tools.md)
- Secure the boundary: [Secrets and Guardrails](secrets-and-guardrails.md)
