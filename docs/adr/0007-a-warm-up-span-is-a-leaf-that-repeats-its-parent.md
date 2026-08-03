# ADR-0007: A warm-up span is a leaf that repeats its parent

Status: accepted (PRO-74)

## Context

PRO-74 specified a forest canonicalizer and two green gates, on the stated
expectation that canonicalization would make repeated identical interactions
compare equal. Measured against the live stack before any of it was built:

**Twelve identical `#load-dashboard` clicks produced five distinct forests.**

The entire difference was two span names:

```
VARIES  0..5  prepare SELECT orders      [5,2,0,0,0,3,2,0,0,0,0,0]
VARIES  0..3  prepare SELECT customers   [3,2,0,0,0,0,1,0,0,0,0,0]
VARIES  0..2  connect                    [2,0,0,0,0,0,0,0,0,0,0,0]
stable  9..9  pool.acquire
stable  5..5  query SELECT orders
stable  1..1  click,  roots = 1 every run
```

Three of the issue's premises did not survive that measurement.

**`pool.acquire` does not vary.** The issue's own comment said its count moves
run to run and that canonicalization would have to absorb it. It is stable at 9.
It appeared to vary only because the sink is append-only and the earlier reading
mixed in abandonment-test traces, whose interactions are torn down mid-flight and
genuinely do less work. **PRO-67 is therefore not a blocker for this issue** — it
is a cost argument, not a determinism one.

**The orphan-root motivation is spent.** The description justifies canonicalizing
a forest rather than a tree by saying "the ~2 orphan click-roots show up as a
diff". PRO-62 removed them: twelve of twelve runs produced exactly one root. The
forest framing is kept anyway — it costs nothing, root count remains part of the
canonical form, and the service-initiated roots raised during PRO-77's session
still need it — but it is no longer load-bearing for the stated reason.

**`prepare` is a child, not a sibling.** It is a leaf child of the `query` span it
prepares; `connect` is a leaf child of `pool.acquire`. Since PRO-77 put the
derived table into identity, a prepare span's identity set is *byte-identical* to
its parent query's. This is what turned a blocklist problem into a category.

## Decision

**A leaf child whose identity projection equals its parent's is a warm-up
artifact, and is absorbed into its parent.**

It carries no information its parent does not already carry. That is the
signature of a cache miss — "this call also had to do first-time setup" — and it
is the whole of the measured non-determinism. Over 320 real spans the rule
absorbed exactly the 18 `prepare` spans and 2 `connect` spans, with no false
positives.

The rule is deliberately **name-free**. Nothing in `harness/canonical.mjs` knows
what pgx is, so it does not rot when instrumentation renames a span or a second
driver arrives. The alternative considered was declaring `prepare *` and
`connect` in `contract.json`; it was rejected because `contract.json` classifies
attributes rather than spans, and adding span-level classification to the single
source of truth in order to name one library's internals is a worse trade than a
structural rule that happens to catch them.

Three bounds, each pinned by an assertion rather than described:

- **Parent-to-child only, never sibling-to-sibling.** The interaction really does
  run `query SELECT orders` five times, and deduplicating identical siblings
  would erase that. Repeats are signal.
- **Leaves only.** A node holding a subtree is not an artifact whatever its own
  identity says.
- **A self-recursive call is absorbed too**, and so is an entirely
  uninstrumented subtree — two spans that both project to the empty identity are
  indistinguishable from a warm-up pair. Excluding either needs a name-differs
  guard, which is a decision rather than an oversight.

**The absorbed count is reported beside the canonical form and never inside it.**
It varies 0–10 per interaction by design, so hashing it would restore exactly the
non-determinism the collapse removes. Dropping it silently would blind the gate
to connection-pool churn — the 3 a.m. signal PRO-67 was written to protect. It is
bounded instead, and the bound is a churn detector rather than a tight fit,
because the series is not monotonic: prepares reappeared on runs 6 and 7 after
three clean runs, since the pool recycles connections underneath.

**The node key is `hash(name + kind + identity + sorted(child hashes))`.**
`service.name` is not named in it and does not need to be — the key folds in the
resource identity projection and the contract already classifies `service.name`
as identity-bearing. Naming it separately survived every planted mutation, which
is what redundant looks like, so it was deleted. A service now discriminates
because the contract says it is identity-bearing, not because the harness
hardcoded it.

**The interaction root's start time is clamped to its earliest child's.** The
timing gate caught the root starting 0.3–0.6 ms *after* its own fetch child on
three of six consecutive interactions. The tracker already derived the root's
*end* from its children but took its *start* from `hrTime()` in the click
listener, while `instrumentation-fetch` back-dates a fetch span from the
browser's resource-timing entry — two clocks, disagreeing at sub-millisecond
scale, so which came first was a coin flip. PRO-62's claim that a root's duration
is the interaction's was only true at one end. It is now true at both, by
construction, which is why the gate needs no threshold to believe it.

**The cross-process ordering invariant is reported, not asserted.** Those
timestamps come from two uncorrected clocks — the browser on the host, `relay-go`
in the Docker VM — whose offset drifts: across one 37-minute session the gap on
the same parent/child pair slid from ~20 ms to ~0.5 ms, and 3 of 159 pairs went
negative by up to 0.20 ms. Judging that requires a threshold, and PRO-74's
refusal of tolerances is right: a threshold would drift out of calibration with
the clocks it is measuring. PRO-66's skew correction at ingest is what earns the
assertion. The *duration* half of the invariant **is** asserted across the
boundary, because a duration is a difference of two readings from one clock and
skew cancels out of it.

## Consequences

Mutual equality passes on real spans, including with a cold pool: eight
interactions after a `relay-go` restart absorbed warm-up spans on four of them
(worst 10) and still produced one canonical forest. Before the collapse existed,
that same population produced five.

PRO-63 can build on the gate now rather than after PRO-67. PRO-75's golden gets a
canonical form that already absorbs pool state, so a golden captured on a warm
pool matches a rerun on a cold one.

The gate is blind to whatever the collapse absorbs. That is the trade, and the
absorbed count is the mitigation — it is printed every run, so a pool that starts
thrashing shows up as a number climbing toward the bound rather than as silence.

Every property the gates rest on is pinned by a planted mutation. Two guards were
deleted during that exercise because they survived every mutation: the redundant
`service.name` in the node key, and a fixed-point loop in the collapse that could
never run twice, since the recursion is already bottom-up. Both had looked like
prudence. This is the second ADR to record deleting a guard that survived
mutation — ADR-0006 removed the doubled-quote escape for the same reason — and
the practice is now established: a guard nothing can break is a guard nothing
needs.

`harness/sink.mjs` is the shared sink reader going forward. The three older
end-to-end tests keep their own copies; rewriting three working tests changes
their evidence, and this issue is not the place for it.

## Not settled here

- **Whether the absorbed-count bound is the right instrument at all.** It is a
  ceiling on a series that is not monotonic and whose scale depends on pool size
  and statement count. A rate — absorbed spans per interaction over a window —
  would say more about churn than a maximum does, and nobody has asked for it.
- **Whether the identity-free ceiling matters in practice.** An uninstrumented
  subtree collapses entirely and the canonicalizer goes quietly blind to its
  shape. Nothing in the fixtures hits it, because every real span carries
  `service.name`. It is the shape a future instrumentation gap would take, and
  the gate would not report it.
- **Whether N=100 is the right number.** It is the description's, and at ~1.6 s
  per interaction it costs under three minutes. Nobody has measured what N is
  actually needed to catch the pool's tail behaviour; 100 may be generous or may
  be short.
- **Whether `kind` earns its place in the node key.** It is asserted, so it is
  not redundant in the mutation sense, but the assertion is synthetic — no
  fixture currently produces two spans differing only by kind. PRO-76's relay
  chain is the first thing that plausibly will.
- **What the gate should do about roots that are not interactions.** The forest
  framing anticipates them and the canonical form counts them, but the semantic
  question raised during PRO-77's session — whether a service-initiated root is
  legitimate or is pollution — is still open, and PRO-75's golden will have to
  answer it before it can be authored.
