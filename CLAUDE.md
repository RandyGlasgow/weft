# weft

## Agent skills

### Issue tracker

Issues live in Linear, team **Protoworx** (`PRO-` prefix), accessed via the Linear MCP tools.
There is no PR triage surface — GitHub PRs on `RandyGlasgow/weft` are not a request intake.
See `docs/agents/issue-tracker.md`.

### Triage labels

Five dedicated Linear labels using the canonical names — `needs-triage`, `needs-info`,
`ready-for-agent`, `ready-for-human`, `wontfix` — kept orthogonal to workflow state.
See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `CONTEXT.md` and one `docs/adr/` at the repo root, shared by all
workspaces. See `docs/agents/domain.md`.

## Wrapping up

Close every successful session with a short **plain-language** summary of what was
accomplished — a few sentences someone could follow without having read the diff.

Lead with the outcome and why it matters, not the process. Keep attribute keys, file
paths, function names and issue numbers out of it; those belong in the technical
detail, which this sits *after* and never replaces.

> Instead of: *"Implemented the `sql-table` builtin deriving `db.collection.name`
> from `db.query.text`, inverted the pinned assertion in `identity.test.mjs`."*
>
> Write: *"Database queries used to look identical to the tracing system — it could
> tell you five queries ran, but not what they touched. Now each one records which
> table it hit, so a test can catch it if the data layer changes."*

Applies only to a session that actually succeeded. If work is incomplete, blocked or
failed, say so plainly in the same plain terms — a wrap-up that reads like success
when it was not is worse than none at all.
