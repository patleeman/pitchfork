# Involvement

Involvement sets how much you approve before work proceeds. Pick a
level once, then change it when the work changes. The level applies
to Wiki pages, threads, and delegated work.

## The three levels

- **hands-off**: Act and notify. The agent does reversible work and
  reports after. Use it for routine upkeep and well-understood
  tasks.
- **check-in**: Pause on non-trivial plans and edits. The agent
  shows the plan and waits for approval before acting. Use it for
  new features and unclear requirements.
- **deep-pair**: Approve step by step. The agent asks before each
  significant step. Use it when you want to learn or stay close to
  the work.

Pick a default during onboarding. Main presents the choice as an
ask card with the three levels, then records your pick.

## Where the level applies

Involvement lives on Wiki pages as frontmatter. A page can set
`involvement: hands-off`, `check-in`, or `deep-pair`. Omit it to
inherit from the parent page. A project page can set a stricter
level than the root page, and its Workers follow the project level.

Threads carry their own level too. A thread set to `deep-pair`
pauses on steps even when the project is `hands-off`.

## Change the level

Change the level on the page or thread, not in chat. A chat message
that says "be careful" does not change the stored level. Edit the
Wiki page frontmatter or the thread setting, then confirm with
`fk wiki read <path>`.

## Safety rules that override any level

Some actions pause at every level: irreversible external actions,
money, destructive deletes, and product forks. The agent asks for
explicit approval before these actions, even on `hands-off`. A
level sets the default pace. It does not waive safety.

## Pick a level

Start with `check-in` for a new project. Move to `hands-off` once
the rules are stable and checks pass. Use `deep-pair` for the first
pass through a new area. Change the level when trust changes, not
when a single task feels easy.

See [Wiki and Monologue](wiki-and-monologue.md) for where
involvement appears in the Wiki, and [Verification](verification.md)
for how approval works during landing.
