# Issue tracker: Linear

Issues and PRDs for this repo live in **Linear**, team `Protoworx` (issue prefix `PRO-`).
All operations go through the Linear MCP tools (`mcp__claude_ai_Linear__*`), not a CLI.

The tool schemas are deferred — load them with a single `ToolSearch` call before use, e.g.
`select:mcp__claude_ai_Linear__list_issues,mcp__claude_ai_Linear__save_issue,mcp__claude_ai_Linear__get_issue`.

## Conventions

- **Create an issue**: `save_issue` with `team: "Protoworx"`, `title`, `description`
  (markdown, real newlines — never literal `\n`), and `labels`. Omitting `id` creates.
- **Update an issue**: `save_issue` with the existing `id` — same tool, update semantics.
- **Read an issue**: `get_issue` with the identifier (e.g. `PRO-60`), plus `list_comments`
  for the discussion thread.
- **List issues**: `list_issues` filtered by `team`, `label`, and/or `state`.
- **Comment**: `save_comment` with `issue` and `body`.
- **Apply / remove labels**: `save_issue` with the full desired `labels` array — it replaces
  rather than appends, so read current labels first and send the merged set.
- **Close**: `save_issue` with `state: "Done"`, or `"Canceled"` for `wontfix`.

Assign issues to a Linear **project** when one covers the work; leave unset otherwise.

## Workflow states

`Backlog → Todo → In Progress → Done`, plus `Canceled` and `Duplicate`.
Triage state is carried by labels, not by these states — see `docs/agents/triage-labels.md`.

## Pull requests as a triage surface

Not applicable. Code review happens on GitHub; issue intake happens in Linear. `/triage`
reads Linear only and should never enumerate GitHub PRs for this repo.

## When a skill says "publish to the issue tracker"

Call `save_issue` with `team: "Protoworx"` and no `id`.

## When a skill says "fetch the relevant ticket"

Call `get_issue` with the `PRO-` identifier, then `list_comments` for the same issue.
