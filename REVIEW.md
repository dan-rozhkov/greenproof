# Review guide

Read by the Claude session that reviews a change (via `/code-review` or Claude Code Review). The reviewer is never the session that wrote the code: an author approving its own work misses the same things twice.

## What to flag

- Behaviour that does not match what the change claims to do: check the diff against the PR description or commit message, not just for internal consistency.
- Tests that were weakened to pass: deleted assertions, `.skip`/`.only`, loosened expectations, snapshots regenerated without a reason in the description.
- Errors that are swallowed or turned into silent defaults.
- Secrets, tokens or `.env` values in code, logs, fixtures or test output.
- Anything that writes to production or a shared service (deploy, publish, live DB/bucket, external API with side effects) without an explicit guard.
- Rules from this repo's CLAUDE.md / AGENTS.md that the change breaks.

## What not to flag

- Style the linter and formatter already enforce.
- Refactors nobody asked for, or "could be cleaner" suggestions without a concrete defect.
- Problems that existed before the change, unless the change makes them worse.

## Output

Each finding: file and line, what breaks, and a concrete input or scenario that shows it. If nothing survives that bar, say the change looks correct and stop.
