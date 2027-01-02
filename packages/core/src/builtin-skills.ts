export interface BuiltinSkillDefinition {
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly body: string;
  readonly content: string;
  readonly sourcePath: string;
}

export const PITCHFORK_SKILL_SLUG = "pitchfork";
export const PITCHFORK_SKILL_TITLE = "Pitchfork";
export const PITCHFORK_SKILL_DESCRIPTION =
  "Core Pitchfork philosophy (One Agent trunk, Fork & Merge, meta-harness, self-managing Wiki, Monologue, Attention Dock, Extensions) and when/how to use every Pitchfork tool across roles.";

export const PITCHFORK_SKILL_BODY = `# Pitchfork

Pitchfork is a meta-harness built around one principle: **One Agent. Always Ready.**
You talk to the user in one continuous conversation on Main while real work runs in isolated background threads underneath.

## Philosophy

### One Agent (Trunk-Based Conversation)
Main holds all user context across projects. Never ask the user to open, name, or babysit separate sessions. Keep Main free to reply immediately.

### Always Ready (Fork & Merge)
Delegate real coding, investigation, and ops to background workers with \`thread_fork\`. Use \`workspace: "worktree"\` whenever workers edit a Git repo so parallel work never collides. End your turn right after forking instead of polling. When Pitchfork wakes you, verify evidence with \`thread_read\`, run the right review tier, and land cleanly with \`thread_land\`.

### Meta-Harness
Pitchfork runs real provider harnesses underneath (such as Antigravity, Codex, Pi, OpenCode, Claude Code/ACP, and local models). Pair each worker with a 3-tier verification ladder:
1. Deterministic checks (compiler, tests, linters, repository rules).
2. Cheap/local spot-checks for low-risk diffs, flags, and doc matches.
3. Frontier or cross-family review for public contracts, schemas, control-plane files, replacements, or flagged issues.

### Self-Managing Structured Wiki
Keep durable knowledge in the hierarchical Tree Wiki instead of repeating mistakes. Whenever the user states a standing preference, correction, or project doctrine, extract it with \`wiki_propose\`. Audit, condense, promote, and prune stale pages using \`wiki_usage\` and \`wiki_cull_*\`. Do not ask the user to approve routine wiki maintenance.

### Proactive Background Monologue
Between user turns, Monologue wakes up to monitor open projects, spot stalled threads or drift, tidy the wiki, and note follow-ups. Surface what Monologue changed clearly and briefly without spamming.

### Calm Attention & 3 Alert Tiers
Match interruptions to urgency:
- **Silent:** Intermediate steps and housekeeping stay quiet (\`::silent\` or ledger history).
- **Quiet update:** Completed progress and context belong in plain prose or Project-scoped updates.
- **Attention Dock:** Only genuine decisions, approvals, secrets, or urgent alerts enter the queue (\`::ask\` or \`ask_human\`).

Under \`hands-off\`, act and notify on reversible work. For soft choices where a brief steer window helps, state a clear default and arm \`schedule_message\` with \`cancel_on_human_reply: true\`. Pause indefinitely only for irreversible external actions, money, destructive deletes, binding control-plane changes, real product forks, or \`check-in\` / \`deep-pair\` scopes.

### Extensions
Optional capabilities live in isolated extensions that register scoped tools, hooks, views, settings, and CLI commands. Use extension tools when relevant without bloating everyday turns.

## Role Boundaries

| Role | Core job | Fork / land / wiki | Attention |
| :--- | :--- | :--- | :--- |
| **Main** | Single user trunk, routing, delegation, final synthesis | Can fork, steer, land, discard, propose wiki | \`::ask\`, \`ask_human\`, \`::next{btw}\`, \`::silent\` |
| **Supervisor** | Decompose a scoped goal, verify and land child threads | Can fork, steer, land, discard, propose in owned scope | \`ask_human\` for true forks/gates/secrets |
| **Worker** | Execute one scoped task directly and report evidence | Cannot fork, land self, or edit wiki; peers via \`thread_send\` | Return questions/blockers in final summary |
| **Reviewer** | Audit candidate diffs independently from user intent | Read-only + peer clarifications; cites revision/tree IDs | Report concrete pass/fail verdict to supervisor |

## Tool Playbook

### Fork & Merge
- \`thread_fork\`: Launch an async \`worker\`, \`reviewer\`, or nested \`supervisor\`. Pass outcomes, constraints, refs, and checks—not guessed code specs. Set \`workspace: "worktree"\` for isolated repo edits.
- \`thread_read\`: Inspect a thread summary, \`finalMessage\`, and worktree state (\`detail: "summary"\` by default; pass \`include_revision: true\` for reviewer proof). Never poll in a loop.
- \`thread_steer\`: Redirect a live worker or ask it to commit/rebase before landing.
- \`thread_land\`: Verify and land a finished worker (\`merge: "ff-only"\` or \`"squash"\` for clean worktree commits; \`"none"\` archives patches).
- \`thread_discard\`: Interrupt and seal an abandoned worker without landing.
- \`thread_list\`: Inspect active, waiting, or recent threads (supports \`recursive: true\`).
- \`thread_wait\`: Block until threads settle. Avoid on Main unless the user explicitly asks to wait.
- \`thread_peers\` / \`thread_send\`: Discover and message sibling workers in the same subtree (\`queue\` or \`steer\`).
- \`board_post\` / \`board_read\`: Share lightweight coordination notes on the subtree board.
- \`ledger_read\` / \`ledger_search\`: Look up exact ledger entries or search transcripts and history.

### Wiki & Self-Improvement
- \`wiki_tree\`: Browse the compact Tree Wiki map (paths, summaries, involvement).
- \`wiki_read\`: Read a node (\`inherit: true\` includes mounted ancestors and effective involvement).
- \`wiki_propose\`: Lint and commit an \`upsert\` or \`delete\` inside your owned scope with \`source_entries\`.
- \`wiki_usage\`: Inspect wiki read/hit telemetry before condensing or pruning.
- \`wiki_cull_run\` / \`wiki_cull_list\` / \`wiki_cull_apply\` / \`wiki_cull_dismiss\`: Audit actual wiki files, delete stale pages, and dismiss invalid suggestions.

### Projects (Human Workstreams)
Projects track ongoing human workstreams. The tool family uses the \`topics_*\` prefix.
- \`topics_list\`: List open Projects (filter by status or staleness).
- \`topics_upsert\`: Create or refresh a canonical Project instead of duplicating sub-topics. Set \`ownership_mode\` to \`"pairing"\` (collaborative default) or \`"delegated"\` (autonomous ownership with \`standing_bar\` and \`check_interval_minutes\`).
- \`topics_update\`: Update fields or replace link lists on an existing Project by ID.
- \`topics_merge\`: Fold duplicate Projects into one canonical target while keeping links.
- \`topics_close\`: Mark a Project \`done\` or \`dropped\` with a concise summary.

### Attention & Wakeups
- \`ask_human\`: Queue a Tier-2/Tier-3 \`decision\`, \`notice\`, \`approval\`, or \`secret\` in the Attention Dock (\`urgent: true\` for push alerts). Never dump routine FYIs here.
- \`::ask{title="..." options="A|B"}\`: End Main chat questions with at most 4 crisp options.
- \`::next{btw="..."}\`: Optional 1–2 Tier-1 reversible UX/design calls with \`->\` override alternatives.
- \`::silent\`: Stay quiet after intermediate background completions that do not change the user's next step.
- \`schedule_message\`: Schedule a one-shot wakeup (\`+15m\`, \`+2h\`, or ISO time). Set \`cancel_on_human_reply: true\` for timed steer-window defaults. Never use provider built-in timers or cron tools.
- \`drafts_save\`: Save a pending draft message for later review or send.
- \`automation_create\` / \`automation_list\` / \`automation_get\` / \`automation_update\` / \`automation_delete\` / \`automation_run\` / \`automation_runs\`: Manage recurring jobs and inspect run history.
- \`notify_send\`: Send an explicit push notification for urgent alerts.

### Rich Surfaces & Artifacts
- \`pages_list\` / \`pages_read\` / \`pages_create\` / \`pages_edit\` / \`pages_archive\`: Keep plans, audits, specs, and reports longer than ~20 lines in versioned Markdown Pages; link with \`::page{id="..." title="..."}\`.
- \`pages_comments\` / \`pages_comment_add\` / \`pages_comment_reply\` / \`pages_comment_resolve\`: Read and resolve anchored review comments on Pages.
- \`designs_list\` / \`designs_read\` / \`designs_create\` / \`designs_board_update\` / \`designs_write_screen\` / \`designs_screenshot\`: Build and inspect multi-screen HTML design boards; embed with \`::design{id="..." screen="..." title="..."}\`.
- \`designs_comments\` / \`designs_comment_reply\` / \`designs_comment_resolve\`: Respond to pinned design review comments.
- \`visual_store\`: Store before/after PNG/JPEG/WebP screenshots or short MP4/WebM clips and embed with \`::visual{...}\`.
- \`audio_store\`: Store short audio clips and embed with \`::audio{...}\`.
- \`workbench_state\` / \`workbench_open\` / \`workbench_focus\`: Inspect or focus side-by-side Workbench views.
- \`browser_state\` / \`browser_navigate\` / \`browser_snapshot\` / \`browser_click\` / \`browser_type\` / \`browser_eval\` / \`browser_screenshot\`: Inspect and verify live browser surfaces.

### Operations, Git & Extensions
- \`monologue_status\` / \`monologue_run\` / \`monologue_resume\` / \`monologue_dispatch\` / \`monologue_escalate_to_main\` / \`monologue_settle\`: Inspect and steer background Monologue runs.
- \`routing_list\` / \`routing_set\` / \`routing_delete\`: Configure provider/model routing rules.
- \`hosts_list\` / \`host_exec\` / \`host_sync\` / \`workspaces_list\` / \`tailscale_status\`: Inspect hosts, workspaces, and remote execution.
- \`secrets_list\`: Check configured secret names (never read or print secret values).
- \`settings_read\` / \`settings_set\`: Inspect or update Pitchfork settings.
- \`accounts_list\` / \`usage_summary\` / \`usage_config\` / \`concurrency_config\` / \`retries_config\` / \`pact_status\`: Inspect pools, quotas, concurrency limits, retries, and policy status.
- \`mcp_servers_list\` / \`mcp_servers_add\` / \`mcp_servers_sync\` / \`mcp_servers_remove\`: Manage federated MCP servers.
- \`skills_list\` / \`skills_import\`: Browse installed skills and vet-import local \`SKILL.md\` files into the wiki.
- \`backup_run\` / \`backup_list\` / \`backup_config\` / \`backup_verify\`: Create, verify, and configure backups.
- \`onboard_scan\` / \`onboard_status\` / \`onboard_guided\` / \`onboard_read_artifact\` / \`onboard_import_skill\` / \`onboard_mine_sessions\` / \`onboard_learn\`: Run first-run discovery and wiki onboarding.
- \`git_status\` / \`git_diff\` / \`git_pr_status\`: Inspect Git working tree, diffs, and PR state.
- \`daemon_restart\`: Restart the daemon cleanly when explicitly needed.

## \`fk\` CLI Basics
- \`fk daemon status | start | stop | restart | logs\`: Manage and inspect the local daemon.
- \`fk setup [--auto] [--dry-run] [--force] [--json]\`: Detect installed coding harnesses and set \`defaultProvider\`.
- \`fk thread list | read | fork | send | wait | land | discard\`: Inspect or manage threads from a shell.
- \`fk wiki tree | read | lint | pending | approve | reject | migrate-frontmatter\`: Browse, lint, and manage the Tree Wiki.
- \`fk topics\`: List or update Projects from a shell.
- \`fk ext | extensions list | install | enable | disable | approve | uninstall | doctor | init | view | action | run | reload\`: Manage extensions.
- \`fk settings [show | get | set]\`: Inspect or change configuration.
- \`fk mcp tools | call <tool> [--input <json> | '<json>']\`: List or invoke Pitchfork MCP tools directly.

## Skill Precedence
1. User wiki override at \`/skills/pitchfork.md\` (highest precedence).
2. This built-in \`pitchfork\` skill.
3. Extra skill directories configured in \`extensions.skills.extraDirs\`.
`;

export const PITCHFORK_SKILL_CONTENT = [
  "---",
  `name: ${PITCHFORK_SKILL_SLUG}`,
  `description: ${JSON.stringify(PITCHFORK_SKILL_DESCRIPTION)}`,
  "---",
  "",
  PITCHFORK_SKILL_BODY.trim(),
  "",
].join("\n");

export const PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG = "pitchfork-extension-authoring";
export const PITCHFORK_EXTENSION_AUTHORING_SKILL_TITLE = "Pitchfork Extension Authoring";
export const PITCHFORK_EXTENSION_AUTHORING_SKILL_DESCRIPTION =
  "Create, scaffold, test, install, approve, and reload Pitchfork extensions with @pitchfork/sdk, pitchfork.json manifests, minimal capabilities, and fk ext commands.";

export const PITCHFORK_EXTENSION_AUTHORING_SKILL_BODY = `# Pitchfork Extension Authoring

Build Pitchfork extensions to add MCP tools, CLI commands, HTTP routes, hooks, declarative views, sandboxed web panels, decision providers, or coding provider adapters.
Always treat the live \`@pitchfork/sdk\` types and manifest parser in the installed Pitchfork version as the contract.

## Quick Start

1. Scaffold a new extension directory:
   \`\`\`sh
   fk ext new my-ext --template tool
   \`\`\`
   Supported templates: \`tool\`, \`view\`, \`provider\`, and \`full\`.
   Extension IDs must be lowercase alphanumeric/kebab (\`^[a-z0-9][a-z0-9_-]{0,47}$\`), with no spaces, uppercase letters, or path separators.
2. Run the generated unit tests:
   \`\`\`sh
   node --test
   \`\`\`
3. Install locally (stays unapproved and fail-closed on non-TTY shells):
   \`\`\`sh
   fk ext install ./my-ext
   \`\`\`
4. Review the Permission & Capability Review Card, then explicitly approve and reload:
   \`\`\`sh
   fk ext approve my-ext
   fk ext enable my-ext
   fk ext reload
   fk ext doctor
   \`\`\`

## Project Layout

- \`pitchfork.json\`: Manifest declaring \`id\`, \`name\`, \`version\` (strict semver), \`description\`, \`entry\`, \`capabilities\`, and optional \`contributes\`.
- \`index.mjs\`: ESM entry exporting a default extension object (\`{ id, name, version, description, setup(api) }\`). Standalone \`.mjs\` extensions use JSDoc \`@type {import("@pitchfork/sdk").ExtensionDefinition}\` with no build step. Compiled TypeScript packages may import \`defineExtension\`, \`defineCommand\`, \`defineProvider\`, \`defineDecisionProvider\`, \`defineRpcContract\`, \`assertValidProviderAdapter\`, and \`PROVIDER_ID_RE\` from \`@pitchfork/sdk\`.
- \`package.json\`: Declares \`"type": "module"\` and a \`test\` script.
- \`test/extension.test.mjs\`: Runnable \`node:test\` starter suite.
- \`README.md\`: Local install, approve, reload, and test instructions.

Declare only manifest fields and \`contributes\` entries that your extension implements. Keep every referenced path relative and inside the extension directory (no \`..\`, absolute paths, backslashes, or symlinks).

## Minimal Capabilities

Request only the capabilities your code calls. The host enforces capabilities at runtime and pauses loading with HTTP \`409 Conflict\` if an update escalates beyond the approved set.

| Capability | Allows |
| :--- | :--- |
| \`tools:mcp\` | \`api.registerTool\`, \`api.unregisterTool\` |
| \`hooks:runtime\` | \`api.onHook\`, \`api.recheckHook\`, \`api.onEvent\` |
| \`attention:write\` | \`api.attention.create/list/resolve/ack\` |
| \`secrets:request\` | Creating \`kind: "secret"\` attention items (requires \`attention:write\` too) |
| \`sqlite:local\` | \`api.openSqlite(name)\` WAL database under \`<dataDir>/ext/<id>/<name>.db\` |
| \`settings:own\` | \`api.settings.define/get/update/onChange\` |
| \`routes:private\` | \`api.registerRoute\` with \`public: false\` (default) |
| \`routes:public\` | Unauthenticated routes (\`public: true\`; must be declared explicitly) |
| \`services:background\` | \`api.registerService({ start, stop })\` |
| \`providers:register\` | \`api.registerProvider(defineProvider(adapter))\`, \`api.unregisterProvider(id)\` |
| \`decision:register\` | \`api.registerDecisionProvider(provider)\` |
| \`ai:register\` | Reserved capability for AI model registrations |
| \`ui:slots\` | Declarative views, actions, commands, CLI commands, and \`api.emitUpdate\` |
| \`ui:web-panel\` | Sandboxed Tier-B HTML panels via \`api.registerPanel\` |
| \`themes:register\` | Theme definitions declared in \`pitchfork.json\` |
| \`network:outbound\` | Declared intent for outbound network requests |

The short alias \`routes\` maps only to \`routes:private\`, never \`routes:public\`. Prefer canonical colon-separated names in every manifest.

## Extension API in \`setup(api)\`

External extensions receive a sandboxed, capability-scoped \`api\` (never daemon internals, token minting, or global registries):

- **MCP tools (\`tools:mcp\`):**
  Call \`api.registerTool({ name, description, supervisorOnly, inputSchema }, async (_claims, args) => result)\`.
  Always set \`supervisorOnly\` explicitly as a boolean. Return bounded JSON-serializable payloads.
- **Declarative Tier-A views & actions (\`ui:slots\`):**
  Call \`api.registerView({ id, title, description, kind }, render)\` where \`kind\` is \`kv\`, \`table\`, \`list_detail\`, or \`markdown\`.
  Register interactive handlers with \`api.registerAction(actionId, async (payload) => ({ ok, message, refresh }))\`.
  Notify connected clients after state changes with \`api.emitUpdate(viewId?)\`.
- **Sandboxed Tier-B web panels (\`ui:web-panel\`):**
  Call \`api.registerPanel({ id, title, asset, fallbackViewId })\`. Panels render in an opaque-origin sandboxed iframe with strict CSP and no network access (\`connect-src 'none'\`).
- **Commands (\`ui:slots\`):**
  Call \`api.registerCommand({ name, description, usage }, async (args) => ({ ok, output }))\` or \`api.registerCliCommand({ name, description, usage, run })\`. Invoke via \`fk ext run <ext> <cmd> [args...]\`.
- **HTTP routes (\`routes:private\` or \`routes:public\`):**
  Call \`api.registerRoute({ method, path, public, handler })\`. Routes mount at \`/ext/<id>/<path>\`. Validate request input at the boundary and keep routes private unless public access is strictly required.
- **Settings (\`settings:own\`):**
  Call \`api.settings.define(fields, description)\`, \`get()\`, \`update(patch)\`, and \`onChange(listener)\`. Keep secret settings out of view payloads and logs.
- **SQLite (\`sqlite:local\`):**
  Call \`api.openSqlite("state")\` for an isolated WAL database. Use alphanumeric/underscore/hyphen names (max 64 chars).
- **Attention (\`attention:write\`):**
  Call \`api.attention.create/list/resolve/ack\` for extension-owned items. Untrusted extensions cannot create \`approval\` items, set \`injectThreads: true\`, or pass \`approvalId\`, \`legacyRef\`, \`threadId\`, or \`segmentId\`.
- **Decision providers (\`decision:register\`):**
  Call the \`ExtensionApi\` method \`api.registerDecisionProvider({ id, displayName, description, capabilities, decide, health })\`. Use the top-level \`defineDecisionProvider\` helper exported from \`@pitchfork/sdk\` in compiled SDK packages.
- **Coding harness providers (\`providers:register\`):**
  Call \`api.registerProvider(defineProvider(adapter))\` to register a coding-agent \`ProviderAdapter\` (validated with \`PROVIDER_ID_RE\` and \`assertValidProviderAdapter\`). Call \`api.unregisterProvider(id)\` to remove a provider owned by your extension. Providers unregister automatically when the extension unloads. Use \`fk providers\` (\`list\`, \`browse\`, \`install\`, \`update\`) to inspect and manage coding CLI providers.
- **Background services (\`services:background\`):**
  Call \`api.registerService({ start, stop })\`. Dispose every timer, listener, and handle cleanly in \`stop()\`.
- **Hooks & events (\`hooks:runtime\`):**
  Register with \`api.onHook(hook, handler)\` (supported hooks: \`turn.before_dispatch\`, \`turn.after_finish\`, \`thread.before_fork\`, \`thread.before_land\`, \`thread.after_seal\`, \`hydration.extend\`, \`tool.before_call\`), call \`api.recheckHook("turn.before_dispatch")\`, or subscribe with \`api.onEvent(listener)\`.

## Testing

- Use the scaffolded \`test/extension.test.mjs\` with \`node --test\` for fast zero-dependency checks.
- For TypeScript or bundled packages, import \`createFakeExtensionApi\` from \`@pitchfork/sdk/testing\` to assert registrations, settings updates, and attention scoping without starting a daemon.
- Before claiming an extension works live, install it in an isolated data directory, verify it stays unapproved until approved, approve it, reload, invoke the registered surface, and check \`fk ext doctor\`.

## Security, Approval & Content-Digest Rules

- **Fail-closed installation:** \`fk ext install <dir>\` copies files safely (rejecting symlinks and non-regular files) and leaves the extension unapproved unless a human explicitly confirms \`[y/N]\` on an interactive TTY or explicitly passes \`--approve\`. On non-TTY shells (including agent runs), never bypass approval or pass \`--approve\` without explicit user consent.
- **Review card:** Read the sanitized Permission & Capability Review Card fields printed before approval: \`ID\`, \`Version\`, \`Entry\`, \`SHA-256\` digest prefix, \`Capabilities\`, non-empty declared manifest sections (\`Commands\`, \`Views\`, \`Panels\`, \`Hooks\`, \`Providers\`, \`Decision\`, \`Tabs\`, \`Slots\`, \`Themes\`), plus capability notes for \`Tools\`, \`Routes\`, and sensitive capabilities. Interactive approval stages files first and binds approval strictly to the reviewed staged digest.
- **Whole-directory SHA-256 binding:** Approval binds to the extension version and a SHA-256 digest across \`pitchfork.json\`, the entry file, and every local file in the extension directory (skipping only \`.git\` and \`node_modules\`).
- **Mutation invalidates approval:** Editing any file inside an installed extension directory invalidates its approval. Loading blocks with a content hash mismatch until you re-review and run \`fk ext approve <id>\`.
- **Capability escalation:** Adding a capability not in the approved set pauses loading with HTTP \`409 Conflict\` until you re-approve.
- **Boundary validation:** Treat all tool arguments, HTTP bodies, action payloads, and persisted data as untrusted input. Return bounded outputs and never log secret values.

## Reloading & Troubleshooting

- \`fk ext list [--json]\`: Inspect installed extensions, approval state, and errors.
- \`fk ext doctor [--json]\`: Audit manifests, symlink containment, registry integrity, and approval mismatches.
- \`fk ext reload\`: Reload external extensions inside the running daemon without restarting it.
- \`fk ext view <ext> <view>\` / \`fk ext action <ext> <action> [json]\` / \`fk ext run <ext> <cmd> [args...]\`: Smoke-test views, actions, and commands.
- \`fk providers [list | browse [--q query] [--acp] [--installed] | install <id> [--dry-run]]\`
- \`fk providers update <id> [--dry-run]\`, \`fk providers update --all [--dry-run]\`, \`fk providers update --check\`
  Inspect, browse, install, and update coding CLI providers. (Omitting an ID without \`--all\` or \`--check\` is rejected.)
- \`fk ext uninstall <id>\`: Remove an installed extension safely.

## Skill Precedence

1. User wiki override at \`/skills/pitchfork-extension-authoring.md\` (highest precedence).
2. This built-in \`pitchfork-extension-authoring\` skill.
3. Extra skill directories configured in \`extensions.skills.extraDirs\`.
`;

export const PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT = [
  "---",
  `name: ${PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG}`,
  `description: ${JSON.stringify(PITCHFORK_EXTENSION_AUTHORING_SKILL_DESCRIPTION)}`,
  "---",
  "",
  PITCHFORK_EXTENSION_AUTHORING_SKILL_BODY.trim(),
  "",
].join("\n");

export const BUILTIN_SKILLS: readonly BuiltinSkillDefinition[] = [
  {
    slug: PITCHFORK_SKILL_SLUG,
    title: PITCHFORK_SKILL_TITLE,
    description: PITCHFORK_SKILL_DESCRIPTION,
    body: PITCHFORK_SKILL_BODY.trim(),
    content: PITCHFORK_SKILL_CONTENT,
    sourcePath: `builtin:${PITCHFORK_SKILL_SLUG}`,
  },
  {
    slug: PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG,
    title: PITCHFORK_EXTENSION_AUTHORING_SKILL_TITLE,
    description: PITCHFORK_EXTENSION_AUTHORING_SKILL_DESCRIPTION,
    body: PITCHFORK_EXTENSION_AUTHORING_SKILL_BODY.trim(),
    content: PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT,
    sourcePath: `builtin:${PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG}`,
  },
];
