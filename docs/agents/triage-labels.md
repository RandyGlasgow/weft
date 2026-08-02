# Triage Labels

The skills speak in terms of five canonical triage roles. In Linear (team `Protoworx`)
each role is a dedicated label. Label names match the canonical names exactly.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the
corresponding label string from this table.

## Triage labels vs. workflow state

These labels are **orthogonal** to Linear's workflow states. A triage label says what the
issue needs next; the state says where it is in the pipeline. Typical pairings:

| Triage label      | Usual state |
| ----------------- | ----------- |
| `needs-triage`    | `Backlog`   |
| `needs-info`      | `Backlog`   |
| `ready-for-agent` | `Todo`      |
| `ready-for-human` | `Todo`      |
| `wontfix`         | `Canceled`  |

Apply exactly one triage label at a time — replace rather than accumulate.

## Other labels in this team

`Spike`, `Feature`, `Bug`, `Improvement` classify *what* an issue is; `/app` and `/web`
scope it to an area. These are independent of triage state — preserve them when relabelling.
