# Skills

Skills are runbooks agents load on demand. A Skill tells an agent how
to do a repeated job: run Main, delegate and review work, execute
Background Monologue, curate the Wiki, verify UI renders, or build an
extension.

## What a Skill does

A Skill page has a name, a summary, and steps. When a task matches
the Skill, the agent loads it before acting and follows the steps.
This keeps repeated work consistent across sessions while keeping
everyday prompts lean.

Skills are not standing rules. Standing rules live in the Wiki under
`/root.md`, `/roles/`, `/domains/`, and `/projects/`. A Skill is a
procedure an agent picks up for one runtime scenario or job.

## Transparent starter Skills in your Wiki

All starter Skills live directly in your Wiki under `/skills/<slug>.md`
so you can read, edit, customize, or delete every one of them in the
Wiki UI or Git. There is no hidden built-in fallback: if you delete a
starter Skill, it stays deleted.

| Wiki path                                  | Runtime scenario                                                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `/skills/pitchfork.md`                     | Core overview, role boundaries, scenario map, and `fk` CLI basics                                                       |
| `/skills/pitchfork-tools.md`               | Compact MCP tool index grouped by workflow                                                                              |
| `/skills/pitchfork-main.md`                | Running Main: non-blocking forks, wakeups, steer-first concurrent forks, Projects, Attention Dock, and directives       |
| `/skills/pitchfork-delegation.md`          | Supervisors, Workers, and Independent Reviewers: decomposition, rigor, verification ladder, and de-anchored review      |
| `/skills/pitchfork-monologue.md`           | Background Monologue: cadence, roster syntax, delegated Projects, post-ship sensors, loop caps, and escalations         |
| `/skills/pitchfork-wiki.md`                | Tree Wiki stewardship: `supervisor-auto` ownership, lint rules, provenance, `wiki-cull` audits, and promotion           |
| `/skills/pitchfork-visual-qa.md`           | UI verification: lived-in before/after renders, dark/light and responsive postures, critique, and taste-vs-code reviews |
| `/skills/pitchfork-extension-authoring.md` | Creating, testing, approving, and reloading Pitchfork extensions with `@pitchfork/sdk` and `fk ext`                     |

Every starter Skill passes the Wiki linter (`lintWikiNode`) with zero
errors and zero warnings, so edits in the Wiki UI or via `wiki_propose`
save cleanly.

### Precedence and upgrades

Skill resolution follows this precedence order:

1. Your Wiki pages under `/skills/*.md` (highest priority; single source of truth).
2. Extra skill directories configured in `extensions.skills.extraDirs`.

When Pitchfork upgrades an existing Wiki, it seeds any newly introduced
starter `/skills/<slug>.md` files **once**—never overwriting files you
edited and never resurrecting files you deleted (verified via Git history).
To restore a deleted starter Skill later, check it out from your Wiki Git
history or copy its template from `packages/core/src/builtin-skills.ts`.

## How Skills reach agents

Pitchfork syncs `/skills/*.md` pages from your Wiki into the data
directory and writes a harness-specific skill bundle for each provider
(Antigravity, Codex, Pi, and OpenCode). Each change produces a new
bundle hash so providers pick up edits cleanly.

## Import a Skill

Onboarding can scan local harnesses and import existing skills. The
scan finds instruction files, skill files, and memory files on the
machine. It shows what it found before importing anything. Import
with `onboard_import_skill`, `fk onboard import <id>`, or directly
with `fk skills import <path> [slug]` after reviewing the list.

Imported skills land as Wiki pages under `/skills/<slug>.md` for
review. Vetting checks a local `SKILL.md` file for suspicious
patterns before import. Keep the import reviewed: a skill from
another tool may assume paths or tools this machine does not have.

## Use a Skill

Invoke a Skill with a slash command in the composer:

```text
/<slug> [prompt]
```

A bare slash command loads the Skill. A prompt after it gives the
Skill a target. The agent loads the Skill, runs the steps, and
reports results in the same conversation.

## Write a good Skill

- Name one job. Split a Skill that covers two jobs.
- List steps in order. Name the check at the end.
- State what the Skill does not cover.
- Keep the page short. A Skill that fits on one screen gets used.

See [Wiki and Monologue](wiki-and-monologue.md) for where Skills
sit in the Wiki, [Extensions](extensions.md) for extension authoring,
and [Automations](automations.md) for scheduled work that uses Skills.
