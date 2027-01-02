export interface BuiltinSkillDefinition {
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly body: string;
  /** Valid Agent Skills `SKILL.md` document (`name`, `description` frontmatter). */
  readonly content: string;
  /** Valid Tree Wiki document seeded transparently under `/skills/<slug>.md`. */
  readonly wikiContent: string;
  /** Editable starter Wiki path (`/skills/<slug>.md`). */
  readonly sourcePath: string;
}

function formatAgentSkillContent(slug: string, description: string, body: string): string {
  return [
    "---",
    `name: ${slug}`,
    `description: ${JSON.stringify(description)}`,
    "---",
    "",
    body.trim(),
    "",
  ].join("\n");
}

function formatWikiSkillContent(title: string, summary: string, body: string): string {
  const withoutH1 = body
    .trim()
    .replace(/^#\s+[^\n]+\n+/, "")
    .trim();
  return ["---", `title: ${title}`, `summary: ${summary}`, "---", "", withoutH1, ""].join("\n");
}

function defineStarterSkill(input: {
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly body: string;
}): BuiltinSkillDefinition {
  const body = input.body.trim();
  return {
    slug: input.slug,
    title: input.title,
    description: input.description,
    body,
    content: formatAgentSkillContent(input.slug, input.description, body),
    wikiContent: formatWikiSkillContent(input.title, input.description, body),
    sourcePath: `/skills/${input.slug}.md`,
  };
}

export const PITCHFORK_SKILL_SLUG = "pitchfork";
export const PITCHFORK_SKILL_TITLE = "Pitchfork";
export const PITCHFORK_SKILL_DESCRIPTION =
  "Core overview of Pitchfork, role boundaries, scenario skill map, and fk CLI basics.";

export const PITCHFORK_SKILL_BODY = `# Pitchfork

## Context
Pitchfork runs one continuous Main conversation while coding, ops, and reviews run in isolated background threads.

## Rules
- Keep Main free: delegate multi-step work with \`thread_fork\` and \`workspace: "worktree"\` for Git edits.
- Never poll \`thread_read\` or call \`thread_wait\` on Main; end your turn and wait for wakeup events.
- Pair changes with a 3-tier ladder: deterministic checks, fast spot-checks, then frontier/cross-family review.
- Store durable preferences in the Tree Wiki and routine housekeeping in the ledger; stay quiet unless action is needed.
- Match alerts to urgency: silent ledger updates, quiet plain-prose updates, or Attention Dock items for real decisions.
- Main routes and synthesizes; Supervisors decompose and land; Workers execute one slice; Reviewers audit independently.

## Procedure
1. Load \`/skills/pitchfork-main.md\` when running Main (wakeups, concurrent forks, Projects, Attention Dock, directives).
2. Load \`/skills/pitchfork-delegation.md\` for supervisor, worker, or independent reviewer playbooks.
3. Load \`/skills/pitchfork-monologue.md\` for periodic background wakeups and delegated Projects.
4. Load \`/skills/pitchfork-wiki.md\` before editing, condensing, or culling Tree Wiki pages.
5. Load \`/skills/pitchfork-visual-qa.md\` before editing or reviewing any UI surface.
6. Load \`/skills/pitchfork-extension-authoring.md\` when creating, testing, or approving extensions.
7. Load \`/skills/pitchfork-tools.md\` for the MCP tool quick-reference grouped by workflow.

## Verification
- Use \`fk daemon status|start|stop|restart|logs\`, \`fk thread list|read|fork|land|discard\`, and \`fk wiki tree|read|lint\`.
- Use \`fk ext list|new|install|approve|enable|reload|doctor\`, \`fk topics\`, \`fk settings\`, and \`fk mcp tools|call\`.

## References
- All starter skills live transparently under \`/skills/\`; edit or delete any page directly in the Wiki UI or Git.`;

export const PITCHFORK_TOOLS_SKILL_SLUG = "pitchfork-tools";
export const PITCHFORK_TOOLS_SKILL_TITLE = "Pitchfork Tool Index";
export const PITCHFORK_TOOLS_SKILL_DESCRIPTION =
  "Quick-reference index of Pitchfork MCP tools grouped by workflow and role.";

export const PITCHFORK_TOOLS_SKILL_BODY = `# Pitchfork Tool Index

## Context
Compact map of Pitchfork MCP tools. Edit or trim this page to match your installed extensions.

## Rules
- Fork & merge: \`thread_fork\`, \`thread_read\`, \`thread_steer\`, \`thread_land\`, \`thread_discard\`, \`thread_list\`, \`thread_wait\`.
- Coordination & history: \`thread_peers\`, \`thread_send\`, \`board_post\`, \`board_read\`, \`ledger_read\`, \`ledger_search\`.
- Wiki & culling: \`wiki_tree\`, \`wiki_read\`, \`wiki_propose\`, \`wiki_usage\`, \`wiki_cull_run\`, \`wiki_cull_list\`, \`wiki_cull_apply\`, \`wiki_cull_dismiss\`.
- Projects: \`topics_list\`, \`topics_upsert\`, \`topics_update\`, \`topics_merge\`, \`topics_close\`.
- Attention & timers: \`ask_human\`, \`schedule_message\`, \`drafts_save\`, \`notify_send\`.
- Automations: \`automation_create\`, \`automation_list\`, \`automation_get\`, \`automation_update\`, \`automation_delete\`, \`automation_run\`, \`automation_runs\`.
- Pages & designs: \`pages_list\`, \`pages_read\`, \`pages_create\`, \`pages_edit\`, \`pages_archive\`, \`designs_list\`, \`designs_read\`, \`designs_create\`, \`designs_write_screen\`.
- Comments & boards: \`pages_comments\`, \`pages_comment_add\`, \`pages_comment_reply\`, \`pages_comment_resolve\`.
- Design reviews: \`designs_board_update\`, \`designs_screenshot\`, \`designs_comments\`, \`designs_comment_reply\`, \`designs_comment_resolve\`.
- Media & workbench: \`visual_store\`, \`audio_store\`, \`workbench_state\`, \`workbench_open\`, \`workbench_focus\`.
- Browser tools: \`browser_state\`, \`browser_navigate\`, \`browser_snapshot\`, \`browser_click\`, \`browser_type\`, \`browser_eval\`, \`browser_screenshot\`.
- Monologue: \`monologue_status\`, \`monologue_run\`, \`monologue_resume\`, \`monologue_dispatch\`, \`monologue_escalate_to_main\`, \`monologue_settle\`.
- Ops & hosts: \`routing_list\`, \`routing_set\`, \`routing_delete\`, \`hosts_list\`, \`host_exec\`, \`host_sync\`, \`workspaces_list\`, \`tailscale_status\`.
- Config & safety: \`secrets_list\`, \`settings_read\`, \`settings_set\`, \`accounts_list\`, \`usage_summary\`, \`usage_config\`, \`concurrency_config\`, \`retries_config\`, \`pact_status\`.
- Extensions & skills: \`mcp_servers_list\`, \`mcp_servers_add\`, \`mcp_servers_sync\`, \`mcp_servers_remove\`, \`skills_list\`, \`skills_import\`.
- Backups & git: \`backup_run\`, \`backup_list\`, \`backup_config\`, \`backup_verify\`, \`git_status\`, \`git_diff\`, \`git_pr_status\`, \`daemon_restart\`.
- Onboarding: \`onboard_scan\`, \`onboard_status\`, \`onboard_guided\`, \`onboard_read_artifact\`, \`onboard_import_skill\`, \`onboard_mine_sessions\`, \`onboard_learn\`.`;

export const PITCHFORK_MAIN_SKILL_SLUG = "pitchfork-main";
export const PITCHFORK_MAIN_SKILL_TITLE = "Pitchfork Main Trunk";
export const PITCHFORK_MAIN_SKILL_DESCRIPTION =
  "Run Main: non-blocking forks, wakeups, steer-first concurrent forks, Projects, Attention Dock, and directives.";

export const PITCHFORK_MAIN_SKILL_BODY = `# Pitchfork Main Trunk

## Context
Runbook for Pitchfork's single continuous Main conversation. Edit this page anytime to tune how Main works.

## Rules
- Answer quick questions directly; delegate coding, ops, and multi-step research with \`thread_fork\` (\`workspace: "worktree"\` for Git edits).
- Pass outcomes, constraints, exact file/page/ledger refs, and checks—not guessed code specs; pass prior turn IDs in \`context_refs\`.
- In a concurrent Main fork, check \`<active_threads>\` first and prefer \`thread_steer\` or \`thread_discard\` over duplicate forks.
- Track ongoing workstreams with \`topics_upsert\` (\`pairing\` vs \`delegated\` with \`standing_bar\`); keep titles to 2-5 plain words with no SHAs or IDs.
- Under \`hands-off\`, act and notify on reversible work; for soft choices, state a default and arm \`schedule_message\` (\`cancel_on_human_reply: true\`).
- Pause indefinitely only for irreversible external actions, money, destructive deletes, binding control-plane files, product forks, or \`check-in\`/\`deep-pair\`.
- Put chat choices in \`::ask{title="..." options="A|B"}\` (max 4 options) and call \`ask_human\` for approvals, secrets, notices, or blocking decisions.
- Reserve the Attention Dock for real user actions (approvals, secrets, decisions) and plain-English notices after recovery fails—never raw tool dumps.
- Operational alerts (circuit breakers, failed automations, tripped hooks, budget warnings) wake Main first with bounded retries and a Main-down fallback.
- Even when the user suggests a tool or stack, scan briefly for stronger or newer alternatives and web-search candidates before adopting.
- Keep plans, audits, and reports longer than ~20 lines in Pitchfork Pages, never under a repo's \`docs/\`.
- Keep raw private DMs, transcripts, sensitive records, and secrets outside Git, public repos, logs, and the wiki.
- Use \`::page\`, \`::design\`, fenced \`html-embed\`, at most one \`::visual\` card, and \`::audio\` for rich artifacts; omit \`::next{btw}\` on most turns.
- Never use \`::next\` for questions, replies, or choices; reserve \`::next{btw="Choice -> Alt 1 ; Alt 2"}\` for 1-2 reversible UX calls.

## Procedure
1. After calling \`thread_fork\`, briefly tell the user what started and end your turn immediately without polling.
2. On a wakeup event, inspect evidence with \`thread_read\` (summary) and land via \`thread_land\` (\`ff-only\`/\`squash\`) or \`thread_steer\`.
3. On an operational alert wakeup, diagnose and recover autonomously first; stay \`::silent\` if resolved, or call \`ask_human(kind: "notice")\` in plain English if not.
4. Reply strictly \`::silent\` (or \`::silent{reason="..."}\`) if siblings remain or nothing changed for the user; otherwise write 1-3 plain sentences.
5. Fold duplicate Projects with \`topics_merge\` and close completed or dropped ones with \`topics_close\`.

## Verification
- Confirm replies follow Simple English, omit raw SHAs/PIDs/entity IDs/passing counts unless asked, and leave no stale Attention Dock items.`;

export const PITCHFORK_DELEGATION_SKILL_SLUG = "pitchfork-delegation";
export const PITCHFORK_DELEGATION_SKILL_TITLE = "Pitchfork Delegation & Review";
export const PITCHFORK_DELEGATION_SKILL_DESCRIPTION =
  "Playbooks for Supervisors, Workers, and Independent Reviewers: decomposition, rigor, verification ladder, and review.";

export const PITCHFORK_DELEGATION_SKILL_BODY = `# Pitchfork Delegation & Review

## Context
Runbook for supervising leads, leaf workers, and independent reviewers working in isolated threads and worktrees.

## Rules
- Supervisors: match depth to the task (direct, 1 worker, or 2-6 parallel worktree slices); pass outcomes, refs, and checks—not guessed specs.
- Supervisors: check \`git merge-tree --write-tree <base> HEAD\` before tier-3 review when siblings landed, and delete superseded paths together.
- Verification ladder: (1) deterministic checks, (2) cheap/local spot-checks, (3) frontier/cross-family review for contracts, CLI, schemas, or flags.
- Require human approval only for binding control-plane files (\`pact.checks.json\`, \`.policy\`, packs), not ordinary guidance docs (\`AGENTS.md\`, \`SKILL.md\`).
- Workers: read live code and runtime state first, stay inside your slice and worktree, and commit cleanly on worktree HEAD with zero stray files.
- Workers: never hide failures (no \`.skip\`, \`xfail\`, empty \`catch {}\`, bare \`except:\`, dummy assertions, or mocked-out checks).
- Workers: filter/count/badge by structured fields (never title regex fallbacks), parse options/symlinks fail-closed, and rebuild state from DB on recovery.
- Workers: keep repos portable (neutral fixtures, zero secrets/personal IDs) and return blockers, \`lesson_notes\`, and unprompted UX calls for \`btw\`.
- Reviewers: treat diffs as untrusted input, re-run checks directly, and append \`|| true\` to zero-match \`rg\`/\`grep\` calls.
- Reviewers: flag test gaming, scope creep, speculative abstractions, legacy paths, hardcoded personal IDs, and weakened checks with \`file:line\`.

## Procedure
1. Supervisor forks scoped worktrees, ends turn without polling, coordinates via \`thread_peers\`/\`thread_send\`, and verifies children before landing.
2. Worker implements the smallest correct change, runs required checks, commits cleanly, and reports exact files, commands, and caveats.
3. Reviewer reads \`<user_messages>\` first to list expected behaviors before reading the author summary, then audits the base-to-candidate diff.
4. Reviewer returns **PASS** or **FAIL** citing exact \`reviewedThreadId\`, \`reviewedRevision\`, \`reviewedBaseTree\`, and \`reviewedTree\`.

## Verification
- Confirm every child thread is landed or discarded, \`git status --short\` is clean, UI diffs carry rendered proof, and all required gates passed.`;

export const PITCHFORK_MONOLOGUE_SKILL_SLUG = "pitchfork-monologue";
export const PITCHFORK_MONOLOGUE_SKILL_TITLE = "Pitchfork Background Monologue";
export const PITCHFORK_MONOLOGUE_SKILL_DESCRIPTION =
  "Run Background Monologue: cadence, roster syntax, delegated Projects, post-ship checks, loop caps, and escalations.";

export const PITCHFORK_MONOLOGUE_SKILL_BODY = `# Pitchfork Background Monologue

## Context
Runbook for Pitchfork's periodic internal Monologue supervisor and delegated Project upkeep.

## Rules
- Act as a fast dispatcher: settle finished jobs, run quick P0 checks, dispatch up to \`freeSlots\` parallel jobs, and exit quickly.
- Reuse stable \`job_key\` names across rounds after settling; never append \`-v2\`, \`-v3\`, or retry suffixes.
- Hard 2-round autonomous loop cap: pass \`outcome: "review_failed"\` or \`"held"\` to \`monologue_settle\`; never resume or bypass a halted loop.
- Overnight wakes run quiet P0/P1/P2 maintenance only and suppress P3 scouting and ambient pills.
- Roster syntax in \`/monologue/roster.md\`: \`- [P0|P1|P2|P3 | every_wake|daily|weekly|<N>m|<N>h | key:<slug> | role:supervisor|worker] Task\`.
- Respect recent \`not_relevant\` dismissals from \`monologue_status\` when updating \`/monologue/notes.md\`.
- Cap P1 to 1 inline edit or 1 supervisor per wake; when P0 is healthy, promote overdue P2/P3 items ahead of optional P1 polish.
- Tier 0 (Silent): keep routine checks and healthy sweeps in the ledger and \`/monologue/notes.md\`.
- Tier 1 (\`monologue_escalate_to_main\`): quiet handoff of safe \`hands-off\` ops or worker regressions (max 2 per wake, with cooldown).
- Tier 2/3 (\`ask_human(kind: "notice")\`, \`urgent: true\` for push): strictly human judgment calls, \`check-in\` scopes, deadlines, or failed recoveries.
- Notice copy: plain Simple English (1-2 sentences, short verb buttons); zero raw image tags, container names, thread IDs, filenames, or backticks.

## Procedure
1. Settle finished jobs awaiting review with \`monologue_settle\`.
2. Run P0 checks for stalled/orphaned threads, failing automations, and live daemon logs.
3. Check recently landed ships against linked \`## Sensors\` and \`standing_bar\`; stay silent when healthy or fix reversible regressions.
4. Dispatch due P1 wiki distillation/core back-ports, P2 delegated Project checks, and daytime P3 read-only scouting (untrusted data).
5. Update \`/monologue/notes.md\` via \`wiki_propose\` and reply strictly \`::silent\` when nothing needs user attention.

## Verification
- Confirm no halted loop was re-dispatched, no cryptic internal ID entered a human notice, and dispatch slots stay within limits.`;

export const PITCHFORK_WIKI_SKILL_SLUG = "pitchfork-wiki";
export const PITCHFORK_WIKI_SKILL_TITLE = "Pitchfork Wiki Stewardship";
export const PITCHFORK_WIKI_SKILL_DESCRIPTION =
  "Maintain the Tree Wiki under supervisor-auto: lint rules, provenance, autonomous wiki-cull audits, and promotion.";

export const PITCHFORK_WIKI_SKILL_BODY = `# Pitchfork Wiki Stewardship

## Context
Main and supervising leads own the Tree Wiki under \`supervisor-auto\`. Edit, condense, promote, and prune routinely without asking the user.

## Rules
- Write or update a page only when a future session would otherwise repeat a mistake or miss a standing preference.
- Keep dated logs, one-off decisions, and episodic history in the ledger; never store secrets, tokens, or raw private DMs in the wiki.
- Taxonomy: \`/root.md\`, \`/roles/\`, \`/domains/\`, \`/projects/\`, \`/skills/\`, \`/monologue/\`; mount reusable domains with \`mounts\` globs.
- Keep every page under 80 lines, 3,500 chars, and 200 chars/line; split oversized topics under an \`index.md\`.
- Minimal frontmatter: \`title\`, \`summary\` (<=120 chars), optional \`involvement\` and \`mounts\`; pass provenance via \`source_entries\`, never frontmatter.
- Body rules: no H1 heading; use only \`Context\`, \`Rules\`, \`Procedure\`, \`Verification\`, \`Sensors\`, \`Delegation\`, \`References\`.
- Use flat single-level bullets under rule sections and numbered steps under \`Procedure\`; patch in place instead of appending contradictions.
- Run \`wiki-cull\` autonomously: apply \`delete\` via \`wiki_cull_apply\`, and execute \`trim\`, \`merge\`, and \`promote\` via \`wiki_propose\`.
- Read actual files alongside \`wiki_usage\` telemetry; strip inherited clauses, combine overlapping lines, and hoist general rules up.
- Spot universal, portable rules with zero personal config, back-port them into Pitchfork starter files, then trim duplicate personal copies.

## Procedure
1. Read the target node and its ancestors with \`wiki_read\` (\`inherit: true\`) before editing.
2. Pick the single cleanest home in \`/roles/\`, \`/domains/\`, \`/projects/\`, or \`/skills/\`.
3. Draft minimal, linter-clean edits and commit with \`wiki_propose\` passing exact \`source_entries\`.
4. Fix every linter error returned before retrying a rejected draft.

## Verification
- Confirm \`wiki_propose\` passes with zero lint errors, clean diffs, and no duplicated rules across parent and child nodes.`;

export const PITCHFORK_VISUAL_QA_SKILL_SLUG = "pitchfork-visual-qa";
export const PITCHFORK_VISUAL_QA_SKILL_TITLE = "Pitchfork Visual QA";
export const PITCHFORK_VISUAL_QA_SKILL_DESCRIPTION =
  "Verify UI edits with lived-in before/after renders across themes/postures, pixel critique, and separate taste review.";

export const PITCHFORK_VISUAL_QA_SKILL_BODY = `# Pitchfork Visual QA

## Context
Never ship UI changes blind across desktop, mobile, web, TUI, or design assets. Tests, typechecks, and static lints alone never count.

## Rules
- Capture lived-in stress or live-app baseline renders before editing UI—never toy or empty demos.
- Simulate dark and light themes across affected responsive postures (phone 360/390px, tablet 768px, laptop 1024/1280px, desktop 1440px).
- Inspect rendered pixels directly for hierarchy, alignment, clipping, contrast, spacing, typography, copy clarity, and overflow states.
- Run your visual linter when available (such as \`verve lint\`), plus Rose/Bud/Thorn and Subtraction checks.
- Store before/after frames via \`visual_store\` so Main can render one compact \`::visual{before="..." after="..."}\` card.
- Missing before/after rendered proof, missing themes/postures, or uncritiqued renders is a concrete **FAIL** review finding.

## Procedure
1. Capture and store baseline **before** renders across affected themes and viewports.
2. Implement the UI change and capture **after** renders in the closest production simulation.
3. Critique rendered pixels, refine defects, and re-capture until concrete visual issues are gone.
4. Before \`thread_land\`, run two independent reviews in parallel: **Taste Review** (pixels only: Swap/Squint/Subtraction, anti-slop) and **Code Review** (logic, lifecycle, security, accessibility).

## Verification
- Confirm both reviews passed and final before/after \`visual_store\` blobs are attached for Main to surface.`;

export const PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG = "pitchfork-extension-authoring";
export const PITCHFORK_EXTENSION_AUTHORING_SKILL_TITLE = "Pitchfork Extension Authoring";
export const PITCHFORK_EXTENSION_AUTHORING_SKILL_DESCRIPTION =
  "Create, test, install, approve, and reload Pitchfork extensions with @pitchfork/sdk, manifests, and fk ext.";

export const PITCHFORK_EXTENSION_AUTHORING_SKILL_BODY = `# Pitchfork Extension Authoring

## Context
Build extensions with \`@pitchfork/sdk\`, \`pitchfork.json\`, minimal capabilities, and \`fk ext\`. Treat the installed SDK types as the live contract.

## Rules
- Lowercase alphanumeric/kebab IDs (\`EXTENSION_ID_RE\`: \`^[a-z0-9][a-z0-9_-]{0,47}$\`); keep all paths relative and inside the extension directory (no \`..\` or symlinks).
- Manifest \`pitchfork.json\`: declare \`id\`, \`name\`, \`version\` (strict semver), \`description\`, \`entry\`, \`capabilities\`, and only implemented \`contributes\`.
- Export default \`{ id, name, version, description, setup(api) }\` or use \`defineExtension\`, \`defineCommand\`, \`defineProvider\`, \`defineDecisionProvider\`, and \`defineRpcContract\`.
- Capabilities: \`tools:mcp\`, \`hooks:runtime\`, \`attention:write\`, \`secrets:request\`, \`sqlite:local\`, \`settings:own\`, \`routes:private\`, \`routes:public\`, \`services:background\`.
- More capabilities: \`providers:register\`, \`decision:register\`, \`ai:register\`, \`ui:slots\`, \`ui:web-panel\`, \`themes:register\`, \`network:outbound\`.
- Always pass \`supervisorOnly\` explicitly on \`api.registerTool\`; treat all tool, HTTP, and action inputs as untrusted and return bounded JSON.
- Supported hooks: \`turn.before_dispatch\`, \`turn.after_finish\`, \`thread.before_fork\`, \`thread.before_land\`, \`thread.after_seal\`, \`hydration.extend\`, \`tool.before_call\`.
- Provider APIs: \`api.registerProvider(defineProvider(adapter))\`, \`api.unregisterProvider(id)\`, \`api.registerDecisionProvider(defineDecisionProvider(p))\`.
- Fail-closed install: \`fk ext install\` stages files safely and stays unapproved on non-TTY shells; never pass \`--approve\` without explicit user consent.
- Whole-directory SHA-256 binding: review the card (\`ID\`, \`Version\`, \`Entry\`, \`SHA-256\`, \`Capabilities\`, declared sections); edits invalidate approval and escalations return \`409 Conflict\`.

## Procedure
1. Scaffold with \`fk ext new my-ext --template tool\` (\`tool\`, \`view\`, \`provider\`, or \`full\`) and run \`node --test\`.
2. In TS/bundled tests, import \`createFakeExtensionApi\` from \`@pitchfork/sdk/testing\`.
3. Install with \`fk ext install ./my-ext\`, review the card, then run \`fk ext approve my-ext\`, \`fk ext enable my-ext\`, \`fk ext reload\`, and \`fk ext doctor\`.
4. Smoke-test surfaces via \`fk ext view\`, \`fk ext action\`, \`fk ext run\`, and manage coding providers with \`fk providers update <id>|--all|--check\`.

## Verification
- Confirm \`fk ext doctor\` reports zero errors, unapproved installs stay blocked, and services clean up handles in \`stop()\`.`;

export const PITCHFORK_EXTENSION_AUTHORING_SKILL_CONTENT = formatAgentSkillContent(
  PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_DESCRIPTION,
  PITCHFORK_EXTENSION_AUTHORING_SKILL_BODY,
);

export const BUILTIN_SKILLS: readonly BuiltinSkillDefinition[] = [
  defineStarterSkill({
    slug: PITCHFORK_SKILL_SLUG,
    title: PITCHFORK_SKILL_TITLE,
    description: PITCHFORK_SKILL_DESCRIPTION,
    body: PITCHFORK_SKILL_BODY,
  }),
  defineStarterSkill({
    slug: PITCHFORK_TOOLS_SKILL_SLUG,
    title: PITCHFORK_TOOLS_SKILL_TITLE,
    description: PITCHFORK_TOOLS_SKILL_DESCRIPTION,
    body: PITCHFORK_TOOLS_SKILL_BODY,
  }),
  defineStarterSkill({
    slug: PITCHFORK_MAIN_SKILL_SLUG,
    title: PITCHFORK_MAIN_SKILL_TITLE,
    description: PITCHFORK_MAIN_SKILL_DESCRIPTION,
    body: PITCHFORK_MAIN_SKILL_BODY,
  }),
  defineStarterSkill({
    slug: PITCHFORK_DELEGATION_SKILL_SLUG,
    title: PITCHFORK_DELEGATION_SKILL_TITLE,
    description: PITCHFORK_DELEGATION_SKILL_DESCRIPTION,
    body: PITCHFORK_DELEGATION_SKILL_BODY,
  }),
  defineStarterSkill({
    slug: PITCHFORK_MONOLOGUE_SKILL_SLUG,
    title: PITCHFORK_MONOLOGUE_SKILL_TITLE,
    description: PITCHFORK_MONOLOGUE_SKILL_DESCRIPTION,
    body: PITCHFORK_MONOLOGUE_SKILL_BODY,
  }),
  defineStarterSkill({
    slug: PITCHFORK_WIKI_SKILL_SLUG,
    title: PITCHFORK_WIKI_SKILL_TITLE,
    description: PITCHFORK_WIKI_SKILL_DESCRIPTION,
    body: PITCHFORK_WIKI_SKILL_BODY,
  }),
  defineStarterSkill({
    slug: PITCHFORK_VISUAL_QA_SKILL_SLUG,
    title: PITCHFORK_VISUAL_QA_SKILL_TITLE,
    description: PITCHFORK_VISUAL_QA_SKILL_DESCRIPTION,
    body: PITCHFORK_VISUAL_QA_SKILL_BODY,
  }),
  defineStarterSkill({
    slug: PITCHFORK_EXTENSION_AUTHORING_SKILL_SLUG,
    title: PITCHFORK_EXTENSION_AUTHORING_SKILL_TITLE,
    description: PITCHFORK_EXTENSION_AUTHORING_SKILL_DESCRIPTION,
    body: PITCHFORK_EXTENSION_AUTHORING_SKILL_BODY,
  }),
];
