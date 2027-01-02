# Skills

Skills are runbooks agents load on demand. A Skill tells an agent how
to do a repeated job: scan a repo, review a design, or run a routine
check. Skills live in the Wiki under `/skills/`.

## What a Skill does

A Skill page has a name, a summary, and steps. When a task matches
the Skill, the agent loads it before acting. The agent follows the
steps and reports back. This keeps repeated work consistent across
sessions.

Skills are not standing rules. Standing rules live in the Wiki under
`/root.md`, `/roles/`, `/domains/`, and `/projects/`. A Skill is a
procedure an agent picks up for one job.

## Built-in `pitchfork` Skill

Pitchfork includes a portable built-in `pitchfork` Skill
(`packages/core/src/builtin-skills.ts`, `sourcePath: "builtin:pitchfork"`).
It teaches agents Pitchfork's core workflow—One Agent trunk, Fork &
Merge, Meta-Harness supervision, self-managed Wiki, Background
Monologue, calm attention tiers, and extensions—plus role boundaries,
when to call each tool, and basic `fk` commands.

The built-in Skill is always available across Antigravity, Codex, Pi,
and OpenCode and appears in `skills_list` and the Desktop Skills view.

Skill resolution follows this precedence order:

1. Your Wiki override at `/skills/pitchfork.md` (highest priority).
2. The built-in `pitchfork` Skill.
3. Extra skill directories configured in `extensions.skills.extraDirs`.

To customize how Pitchfork explains its workflow to your agents, create
`/skills/pitchfork.md` in your Wiki; it overrides the built-in copy
cleanly without editing source files.

## How Skills reach agents

Wiki and built-in Skill pages materialize into each provider harness.
Pitchfork syncs skills into the data directory and writes a
harness-specific skill file for each provider. The sync writes a
bundle hash, so a change to a Skill page produces a new bundle. The
agent then loads the Skill by name when a task matches.

## Import a Skill

Onboarding can scan local harnesses and import existing skills. The
scan finds instruction files, skill files, and memory files on the
machine. It shows what it found before importing anything. Import
with `onboard_import_skill` or `fk onboard import <id>` after
reviewing the list.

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
sit in the Wiki, and [Automations](automations.md) for scheduled
work that uses Skills.
