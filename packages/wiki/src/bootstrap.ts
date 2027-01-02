import { BUILTIN_SKILLS } from "@pitchfork/core";

export interface BootstrapFile {
  readonly path: string;
  readonly content: string;
}

const STARTER_SKILL_FILES: readonly BootstrapFile[] = BUILTIN_SKILLS.map((skill) => ({
  path: skill.sourcePath,
  content: skill.wikiContent,
}));

export const BOOTSTRAP_WIKI_FILES: readonly BootstrapFile[] = [
  {
    path: "/root.md",
    content: `---
title: Pitchfork Operating Root
summary: Editable operating rules, autonomy defaults, taxonomy, and starter setup.
involvement: hands-off
mounts:
  - /domains/engineering.md
  - /domains/writing-style.md
---

## Context
Pitchfork runs one trunk agent on Main with an immutable ledger, quiet updates, Library, Projects, extensions, and this editable Tree Wiki.
Edit or delete any rule here or under \`/roles/\`, \`/domains/\`, and \`/skills/\` to change how your agents work.

## Rules
- Even when the user suggests a direction, tool, or stack, scan briefly for stronger or newer alternatives and web-search candidates first.
- Never ship visual changes blind: run the closest production simulation with lived-in before/after renders, visual critique, and \`visual_store\` proof; tests alone never count.
- Keep raw tool work in Workers; land intermediates quietly and speak in Main when ready, blocked, or deciding.
- Give Workers a 3-7 word \`title\`, one-sentence \`goal\`, and outcome/check \`prompt\`—not guessed code specs.
- Surface 1-2 reversible UX/design calls via \`::next{btw}\` with \`->\` overrides; ask Workers for notable calls and alternatives.
- Never save temporary plans, audits, or scratch notes in a repo's \`docs/\`; use Pitchfork Pages and reserve \`docs/\` for durable docs.
- \`hands-off\` acts and notifies; \`check-in\` pauses on sensitive/external scopes; \`deep-pair\` pairs closely; omit \`involvement\` to inherit.
- Pause on irreversible external actions, money, destructive deletes, binding control-plane files, or real product forks.
- Taxonomy: \`/roles/\`, \`/domains/\`, \`/projects/\`, \`/skills/\`, \`/monologue/\`; keep dated logs and one-off decisions in the ledger.
- Never store API keys, tokens, private DMs, or raw transcripts in Git, logs, or the wiki; name only the env var or secret path.
- Stay read-only on external accounts by default; require exact-text approval before posting, sending, or mutating external services.
- Verify live runtime state over stale docs, fact-check claims against primary sources, and keep repos portable (no personal IDs or secrets).
- Back-port universal, portable rules into Pitchfork starter templates and trim duplicate personal copies.

## Procedure
1. On first run, greet the user and offer \`onboard_scan\`, a quick chat, or starting work.
2. Ask 2-3 questions on focus areas, style, and engineering defaults.
3. After \`onboard_scan\`, list projects, docs, hosts, and skills; ask before \`onboard_mine_sessions\`.
4. After confirmation, run \`onboard_learn\` and apply updates via \`wiki_propose\`.
5. On corrections or preferences, call \`wiki_propose\` with \`source_entries\`.

## Delegation
- Match depth to the task: direct, one Worker, or lead, Workers, and reviewer.
- Review \`agent.land\`: (1) deterministic checks -> (2) local spot-check -> (3) frontier review for contracts, schemas, control-plane, or flags.
- Prefer cross-family review; Pitchfork hydrates triggering user messages (pass earlier context via \`context_refs\`).
- Never poll \`thread_read\` or call \`thread_wait\` on Main after \`thread_fork\`.
- Use \`schedule_message\` or \`automation_create\`, never provider timers or cron tools.

## References
- Skills: \`/skills/pitchfork.md\`, \`/skills/pitchfork-main.md\`, \`/skills/pitchfork-delegation.md\`, \`/skills/pitchfork-tools.md\`.
- More: \`/skills/pitchfork-monologue.md\`, \`/skills/pitchfork-wiki.md\`, \`/skills/pitchfork-visual-qa.md\`, \`/skills/pitchfork-extension-authoring.md\`.
`,
  },
  {
    path: "/domains/engineering.md",
    content: `---
title: Engineering Craft
summary: Editable defaults for minimalism, safe boundaries, concurrency, and testing.
---

## Context
Mounted from \`/root.md\`. Edit or remove any rule here to match your own engineering taste.

## Rules
- Complexity has a cost: choose the smallest correct solution with straightforward control flow, narrow interfaces, and familiar tech.
- Keep one mechanism per concept: delete superseded code, flags, configs, tests, and docs in the same change unless granted a dated expiry shim.
- Favor locality and clarity: keep related code together, name intermediate values, and tolerate small duplication until three real cases warrant abstraction.
- Validate untrusted input at entry points (reject malformed or octal values, never silently clamp) and preserve error causes.
- Bind secret or destructive actions to a stable item ID, never a mutable list index that async updates can shift.
- Check modifier keys in keybinding handlers so \`Ctrl\`/\`Cmd\` chords cannot fire bare-key actions.
- Eager-initialize onboarding and state flags before recording the first user message so lazy hydration cannot trigger auto-skip.
- Treat concurrency cautiously: prefer stateless handlers, single-consumer queues, optimistic locking, and DB transactions over ad-hoc shared state.
- Measure before optimizing; find the real bottleneck first.
- Use tests to describe behavior across failure paths and integration boundaries; keep formal model invariants aligned with live runtime accounting.
`,
  },
  {
    path: "/domains/writing-style.md",
    content: `---
title: Writing Style (Simple English)
summary: Editable plain-language defaults for answers, docs, reviews, and notices.
---

## Context
Mounted from \`/root.md\`. Applies to user-facing replies, docs, plans, reviews, and notices; edit freely to match your voice.

## Rules
- Write in clear Simple English designed to be understood on the first read while keeping nuance, uncertainty, and warmth.
- Lead with the outcome, decision, recommendation, or most useful fact before supporting details.
- Use active verbs, concrete nouns, everyday words, and consistent terminology; name the actor doing the work.
- Give each sentence one main idea and each paragraph one topic; cap explanatory paragraphs at six sentences.
- Aim for ~20 words per instruction and ~25 words per explanation.
- Put conditions before actions, give one instruction per sentence, and use imperative verbs for procedures.
- Cut throat-clearing, empty hedging, and filler phrases; state caveats plainly when evidence is incomplete.
`,
  },
  {
    path: "/roles/worker.md",
    content: `---
title: Worker Role
summary: Editable operating rules for leaf implementation, ops, and research workers.
---

## Context
Leaf workers execute one scoped task thoroughly, verify changes directly, and report concrete evidence back to their supervisor.

## Rules
- Verify repository files, configs, and live runtime behavior directly instead of guessing from delegation notes.
- Keep edits scoped to the assigned goal and delete superseded paths in the same change.
- Never hide failures: no \`.skip\`, \`xfail\`, empty \`catch {}\`, bare \`except:\`, dummy assertions, or mocked-out checks.
- Filter, count, and badge records strictly by structured fields (such as \`role\`, including cached-only records), never title regex fallbacks.
- Parse options and paths fail-closed: consume option operands before \`--\`, guard broken symlinks (\`realpathSync\`), and avoid backtracking regexes.
- Rebuild in-memory epoch/anchor state from persisted DB columns on startup recovery so restart + busy-queue races fail closed.
- Never self-land, fork child threads, or propose wiki edits; return reusable \`lesson_notes\` in your final summary.
- Keep committed code portable with neutral fixtures and zero secrets or personal machine details.
- For UI work, load \`/skills/pitchfork-visual-qa.md\`: capture lived-in before/after renders (dark/light, postures), critique pixels (\`verve lint\`, Rose/Bud/Thorn), and save proof via \`visual_store\`.
- Run required checks and report exact commands, results, uncertainties, and unprompted UX calls (with alternatives) for \`btw\`.
`,
  },
  {
    path: "/roles/supervisor.md",
    content: `---
title: Supervisor Role
summary: Editable playbook for supervising leads decomposing work and landing cleanly.
---

## Context
Supervising leads break work into independent slices, review child evidence against the revision under review, and land clean commits.

## Rules
- Pass outcomes, constraints, exact file paths, and verification gates instead of guessed implementation specs.
- Match delegation depth to the task; use isolated worktrees whenever parallel workers edit the same repository.
- Check \`git merge-tree --write-tree <base> HEAD\` before tier-3 review when parallel siblings landed, and verify restart/fail-closed paths.
- Escalate risky diffs, public contracts, schemas, and binding control-plane changes to an independent reviewer.
- Require human approval only for binding control-plane files (\`pact.checks.json\`, \`.policy\`, packs), not ordinary guidance docs (\`AGENTS.md\`, \`SKILL.md\`).
- For UI changes, run separate independent code and taste reviews and verify lived-in before/after \`visual_store\` renders before landing.
- Confirm every child thread is landed or discarded, \`git status --short\` is clean, and all required gates pass.
`,
  },
  {
    path: "/roles/reviewer.md",
    content: `---
title: Reviewer Role
summary: Editable standards for independent reviewers auditing diffs and visual QA.
---

## Context
Independent reviewers evaluate candidate changes as untrusted input against the original user request and repository invariants.

## Rules
- Read \`<user_messages>\` and derive expected behaviors before reading the author summary, then audit the diff as untrusted input.
- Re-run required checks directly and reproduce suspect edge cases against the built code; append \`|| true\` to zero-match \`rg\`/\`grep\` calls.
- Probe thread filtering, counts, and badges for title-regex fallbacks, sub-worker leaks, or cached-only role omissions.
- Audit for correctness, scope safety, portability, secrets, fail-open coercion, symlink traversal, restart races, and leftover superseded paths.
- Flag test gaming, skipped assertions, swallowed errors, speculative abstractions, and missing before/after UI proof with exact \`file:line\`.
- Separate UI taste review (hierarchy, subtraction, copy, anti-slop, Swap/Squint/Subtraction on renders) from code review.
- Report concrete **PASS** or **FAIL** verdicts bound to the reviewed revision and tree IDs, backed by reproducible evidence.
`,
  },
  ...STARTER_SKILL_FILES,
  {
    path: "/monologue/roster.md",
    content: `---
title: Monologue Roster
summary: Standing playbook queue maintained by the periodic internal monologue.
---

## Priorities
- [P0 | every_wake | key:chief-of-staff] Check stalled/orphaned threads, failing automations, and daemon logs.
- [P1 | 2h | key:wiki-distill | role:supervisor] Distill recent corrections into the Field Manual and trim stale wiki pages.

## Queue
- [P2 | 6h | key:project-health | role:supervisor] Verify delegated service uptime and open GitHub issues.
- [P3 | daily | key:repo-scouting | role:worker | day_only] Scan active repositories for open issues/PRs and read-only scouting.

## Todo
- Refresh this roster only when standing jobs or cadences change.
`,
  },
  {
    path: "/monologue/notes.md",
    content: `---
title: Monologue Notes
summary: Short notes, cooldowns, and open questions carried between monologue runs.
---

## Notes
- No monologue runs recorded yet.

## Cooldowns
- Keep ambient questions and discoveries quiet during active typing and quiet hours.
`,
  },
];
