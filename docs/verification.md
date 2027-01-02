# Verification

Verification checks a Worker's work before it lands. Only the owning
supervisor lands work. Workers and reviewers cannot land themselves.

## The three tiers

Verification runs in three tiers, in order:

1. **Deterministic checks.** Run the project's tests, lint, type
   checks, and format checks. A failing check blocks landing.
2. **Local spot-check.** The supervisor reads the diff and checks it
   against the goal. This catches wrong scope and missed requirements.
3. **Independent review.** A reviewer thread audits the diff from a
   separate angle. Use it for contracts, schemas, control-plane
   files, and security-sensitive changes.

Not every change needs all three tiers. Match depth to risk. A small
text fix needs tier 1 and a quick spot-check. A schema change needs
tier 3 as well.

## What gets recorded

Verification records the reviewer thread, the revision reviewed, and
the tree hashes reviewed. The record stores `reviewedRevision`,
`reviewedThreadId`, `reviewedTree`, and `reviewedBaseTree` together.
If the tree changes after review, the old record no longer matches.
The supervisor must review the new tree before landing.

This rule stops stale approvals. A green check from an earlier
revision does not approve a later one.

## Landing

The supervisor checks evidence against the exact revision under
review, then lands the work. Landing uses the native merge path and
keeps the Ledger entry. If checks fail, the supervisor sends the
work back with the failing check named.

## When to ask for a reviewer

Ask for a reviewer when:

- The change touches a shared contract or a schema.
- The change alters control-plane behavior.
- The change affects security or access.
- The change is hard to spot-check by reading alone.

See [Involvement](involvement.md) for how your involvement level
changes who approves what, and [Wiki and Monologue](wiki-and-monologue.md)
for rules that apply during review.

## Verification record

A good verification note names:

- The checks run and their result.
- The revision and tree that were reviewed.
- Any reviewer thread used.
- What the supervisor spot-checked.

Keep notes short. The record exists so a later reader can trust the
landing without rerunning everything.
