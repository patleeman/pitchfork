# Projects and Pages

A Project groups work in one Main conversation. A Page stores a longer
answer, plan, or report that Main can reuse later.

## Projects

A Project has a goal, a state, and a set of delegated Workers. The left
rail lists Projects. Click one to filter Main to that Project and clear
its quiet-update dot. The header strip shows the state: `Active`,
`Parked`, or `Done`, plus delegated work and the goal.

Use a Project when work spans many turns. Keep a short task in Main
without a Project. Create a Project before delegating several Workers
to the same goal, so results land in one place.

Projects do not reset Main. Main stays one continuous conversation.
The Project filter only changes what you see.

## Pages

Pages hold durable writing: audits, research, plans, and specs. A
Worker creates a Page when its answer runs longer than a chat reply and
another session should reuse it. Main reads a Page by ID or path and
can edit it with a revision check, so two edits do not overwrite each
other silently.

Ask for a Page when you want a record you can reopen:

> Audit the login flow and write a Page with findings and next steps.

Agents use `pages_create` and `pages_edit` for this work. A Page is
not a task list. It stores knowledge, not a queue of work.

## Projects (Topics)

Projects and Topics are the same entity in Pitchfork (`TopicRecord`
in the `topics` extension store, managed through `topics_*` tools and
`fk topics`). A Project links related threads, Pages, Designs, a
standing bar, and an ownership mode (`pairing` or `delegated`). Use
Projects to keep related work grouped by goal rather than by time.

## Work with Pages

1. Ask Main for the Page by name or goal.
2. Read the Page. Check its revision before asking for edits.
3. Ask for edits that name the exact section to change.
4. Link the Page from the Project when later work depends on it.

See [Concepts](concepts.md) for Projects in the wider model and
[Composer](composer.md) for follow-up messages that build on a Page.

## What Pages are not

Pages do not replace the Ledger. The Ledger records history. Pages
store current knowledge. Pages also do not replace the Wiki. The Wiki
holds standing rules. A Page holds a specific answer about a task.
