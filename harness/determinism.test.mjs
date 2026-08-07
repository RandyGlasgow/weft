/**
 * The green gates: mutual equality and timing invariants (PRO-74), plus the
 * content assertions that make the agreement mean something (PRO-63).
 *
 * Fires the canonical interaction N times against a live stack, canonicalizes
 * each resulting forest, and asserts they are all the same forest. Mutual
 * equality needs only the canonicalizer, so it landed one step before the golden
 * exists and there was never a state in this project with no working determinism
 * assertion.
 *
 * ## Why mutual equality is not enough on its own, and what PRO-63 adds
 *
 * Mutual equality is a **relative** claim: the 100 runs agree with each other. It
 * is silent about *what* they agree on. If the slow branch disappeared from all
 * 100 runs, or every run were abandoned identically, the runs would still agree
 * and this gate would still be green — a nondeterministic tracer is what it was
 * built to catch, and a uniformly wrong one walks straight past it.
 *
 * Sections 1 and 3 are the absolute claims that close that hole, and they are the
 * reason PRO-63 is a separate issue from PRO-74 rather than a rename of it. Each
 * one names a property of the interaction that is true independent of any other
 * run: the population is exactly what was driven (§1), and the forest they agree
 * on is the real one (§3). Neither is derivable from the other 99 runs.
 *
 * The rule for adding to them: an assertion belongs in §2 if it compares runs and
 * in §1/§3 if it would still be checkable with `RUNS=1`.
 *
 * `canonical.test.mjs` asserts the canonicalizer's own properties over synthetic
 * spans and needs no stack. Read its result first when this goes red: a defect in
 * the instrument fails there legibly, where here it reads only as "the SDK is
 * non-deterministic".
 *
 * Run against a live stack: `make dev`, then `make test-e2e`.
 *
 * Skew is deliberately NOT exercised here. The timing gate is green under
 * baseline and red under injected skew by design, so injecting it in the default
 * run would make the gate go red for the right reason at the wrong time.
 */
import { chromium } from "playwright";
import { canonicalize, timingViolations, WARMUP_BOUND } from "./canonical.mjs";
import { readUntil, settledOffset } from "./sink.mjs";
import { contract } from "@weft/contract/fixtures";

const c = await contract();
const WEB = "http://localhost:5173";

/**
 * The description says 100. It is overridable because a developer iterating on
 * the canonicalizer should not wait three minutes to see a change, not because
 * the gate's number is negotiable — CI runs the default.
 */
const RUNS = Number(process.env.WEFT_RUNS ?? 100);

/**
 * Flush every FLUSH_EVERY interactions rather than once at the end. The browser
 * SDK's queue is bounded, and 100 interactions' worth of spans arriving as one
 * burst is a dropped-span risk that would read as non-determinism — the gate
 * accusing the SDK of the harness's mistake.
 */
const FLUSH_EVERY = 10;

const failures = [];
const check = (ok, label, detail = "") =>
  ok
    ? console.log(`  PASS  ${label}`)
    : (console.log(`  FAIL  ${label}`), failures.push(`${label}${detail ? " — " + detail : ""}`));

// --- drive -----------------------------------------------------------------
//
// One browser and one page for all N interactions, at ~1.6 s per run against
// ~4.9 s for a fresh launch each time — 100 runs in under three minutes rather
// than eight, which is the difference between a gate people run and one they
// skip. Safe because the variation this gate exists to catch is server-side:
// `interaction-root.test.mjs` case 6 already pins the browser-side shape as
// stable across repeats, and the warm-up spans that actually move run to run
// come from the database connection pool, which a warm browser cannot hide.

console.log(`\ndriving ${RUNS} identical interactions (WEFT_RUNS to change)\n`);

// Not a bare offset: the previous test in the suite is still landing spans for
// seconds after it exits. See settledOffset — a plain offset here counted 109
// interactions out of 100 driven.
const from = await settledOffset();
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(WEB, { waitUntil: "load" });

for (let i = 0; i < RUNS; i++) {
  await page.evaluate(() => {
    window.__weftSeen = (window.__weftSettled?.() ?? []).length;
  });
  await page.click("#load-dashboard");
  // The SDK's own settled signal, not the UI's. The DOM says "done" at the last
  // response, ~300 ms before the last span exists, so waiting on text is a race.
  await page.waitForFunction(() => (window.__weftSettled?.() ?? []).length > window.__weftSeen, null, {
    timeout: 30_000,
  });
  if ((i + 1) % FLUSH_EVERY === 0) {
    await page.evaluate(() => window.__flushTraces());
    process.stdout.write(`  ${i + 1}/${RUNS}\n`);
  }
}
await page.evaluate(() => window.__flushTraces());
await browser.close();

// --- collect ---------------------------------------------------------------

const isInteraction = (s) => s.attributes["weft.interaction"] === true;

const spans = await readUntil(
  from,
  (ss) => {
    const roots = ss.filter(isInteraction);
    if (roots.length < RUNS) return false;
    // Every interaction's backend half has landed: three server spans per trace.
    const traces = new Set(roots.map((r) => r.traceId));
    return [...traces].every(
      (t) => ss.filter((s) => s.traceId === t && s.name.startsWith("GET /api/")).length === 3,
    );
  },
  120_000,
);

const roots = spans.filter(isInteraction);
console.log(`\ncollected ${spans.length} spans, ${roots.length} interaction roots\n`);

check(roots.length === RUNS, `all ${RUNS} interactions reported`, `saw ${roots.length}`);

// --- 1. the population is exactly what was driven ---------------------------
//
// The canonical form counts roots, so a fragmented interaction would already
// show up as a forest diff below. This asserts it directly anyway, because the
// grouping used here is by trace id: a run that split across two traces would be
// filed as two separate forests rather than as one forest with two roots, and
// the diff would be a count mismatch rather than the shape mismatch it really
// is. Asserting it here keeps that legible.

console.log("1. the population: one interaction, one trace, nothing else");

const byTrace = new Map();
for (const s of spans) {
  if (!byTrace.has(s.traceId)) byTrace.set(s.traceId, []);
  byTrace.get(s.traceId).push(s);
}
const interactionTraces = [...byTrace.entries()].filter(([, ss]) => ss.some(isInteraction));

check(
  interactionTraces.length === RUNS,
  `${RUNS} interactions produced ${RUNS} traces`,
  `saw ${interactionTraces.length}`,
);

const forests = interactionTraces.map(([, ss]) => ss);
const rootCounts = forests.map((f) => canonicalize(f, c).roots.length);
check(
  rootCounts.every((n) => n === 1),
  "every interaction is a single-rooted forest",
  `root counts: ${[...new Set(rootCounts)].join(", ")}`,
);

// Stranded roots, asserted over the WHOLE slice rather than over `forests`.
//
// That distinction is the assertion. `interactionTraces` above keeps only traces
// that contain an interaction root and silently drops the rest, so a backend
// trace with no interaction above it — the exact pollution PRO-63 lists — was
// being filtered out by the very step that was supposed to notice it. Everything
// downstream inherits that filter, which is why this reads `spans` directly.
//
// "Root" here is `buildForest`'s rule, deliberately: a span whose parent is not
// in the slice, which covers both a true root and an orphan whose parent never
// arrived. Both are defects at this point in the run — `readUntil` has already
// waited for every trace's server spans — and they are different defects, so the
// detail prints which spans and under what missing parent.
//
// Scope note: zero is the right number *for this run*, not a general ruling that
// a service-initiated root is illegitimate. Nothing in this fixture emits one —
// the loop drives clicks and nothing else — so any root here that is not an
// interaction is either pollution or a fragmented trace. Whether a genuinely
// service-initiated root is legitimate is still open and belongs to PRO-75,
// which has to bake an answer into the golden.
const spanIds = new Set(spans.map((s) => s.spanId));
const stranded = spans.filter((s) => !isInteraction(s) && (!s.parentSpanId || !spanIds.has(s.parentSpanId)));
check(
  stranded.length === 0,
  "zero stranded roots — every root in the slice is an interaction",
  stranded
    .slice(0, 5)
    .map((s) => `${s.resource["service.name"]}/${s.name}${s.parentSpanId ? ` (orphan, parent ${s.parentSpanId} absent)` : " (no parent)"}`)
    .join("; "),
);

// Abandonment flags. The contract marks both as identity-bearing, so a run that
// tore down mid-interaction produces a different canonical forest and §2 would
// catch it — but only while some runs are clean. If the loop were tearing down
// every interaction the same way, all 100 would agree and §2 would go green on a
// population of 100 broken traces. This is the absolute version of that check.
//
// `in`, not a truthiness test: `weft.truncated: false` is still a span that went
// through the teardown path, and reading it as "fine" would hide exactly the case
// where teardown ran and decided it had nothing to truncate.
const flagged = spans.filter((s) => "weft.abandoned" in s.attributes || "weft.truncated" in s.attributes);
check(
  flagged.length === 0,
  "no span was abandoned or truncated — nothing tore down mid-interaction",
  flagged
    .slice(0, 5)
    .map((s) => `${s.name} (abandoned=${s.attributes["weft.abandoned"]}, truncated=${s.attributes["weft.truncated"]})`)
    .join("; "),
);

// --- 2. mutual equality ----------------------------------------------------

console.log("\n2. mutual equality: N identical interactions are one canonical forest");

const canon = forests.map((f) => canonicalize(f, c));
const distinct = new Map();
canon.forEach((r, i) => {
  const k = JSON.stringify(r.roots);
  if (!distinct.has(k)) distinct.set(k, []);
  distinct.get(k).push(i + 1);
});

check(
  distinct.size === 1,
  `${RUNS} interactions produce 1 canonical forest`,
  distinct.size > 1
    ? `saw ${distinct.size}:\n` +
      [...distinct.values()]
        .map((runs) => `      ${runs.length} run(s): ${runs.slice(0, 8).join(",")}${runs.length > 8 ? "…" : ""}`)
        .join("\n")
    : "",
);

// The gate must be capable of failing. A canonicalizer that hashed everything to
// a constant would pass the assertion above perfectly, and this is what says it
// did not: the forest of a real interaction is not the forest of an empty one.
// This is the weakest form of the liveness argument — §3 is the strong one, and
// it holds over the raw spans rather than over the canonical form, so a
// degenerate canonicalizer fails here and a degenerate *interaction* fails there.
check(
  canon.length > 0 && JSON.stringify(canon[0].roots) !== JSON.stringify(canonicalize([], c).roots),
  "and that forest is not the empty one — the gate can still fail",
);

// --- 3. the slow branch, present in every run -------------------------------
//
// The interaction's defining shape is an asymmetric fan-out: three concurrent
// branches, one of which is slow on purpose (`SELECT pg_sleep(0.5)` in
// `fixtures/relay-go/handlers.go`). It is the reason this fixture is worth
// tracing at all, and §2 cannot see it — 100 runs that had all quietly lost it
// would still be 100 identical forests.
//
// Two assertions, because "present" and "slow" fail for different reasons and a
// single check would conflate them. Deleting the query breaks the first;
// changing `pg_sleep(0.5)` to `pg_sleep(0)` breaks only the second.
//
// **Identified structurally, not by query text.** `db.query.text` never reaches
// the sink — PRO-65's default-deny allowlist drops it — so there is nothing to
// match `pg_sleep` against, and a probe looking for it found zero spans in a run
// where all 12 sleeps had happened. What identifies it instead is the absence of
// a derived table: PRO-77 derives `db.collection.name` from the SQL, and
// `SELECT pg_sleep(0.5)` has no FROM clause, so it is the one query span in the
// interaction with no table. That is a real consequence of two shipped
// decisions rather than a coincidence, but it *is* indirect — if PRO-77's parser
// ever learns to name tableless queries, this is the assertion that goes red and
// this comment is why.

console.log("\n3. the slow branch is present, and is the slow one");

const SLOW = "GET /api/analytics";
const FANOUT = ["GET /api/orders", "GET /api/customers", SLOW];
// BigInt first, then divide. A unix nanosecond timestamp is ~1.8e18, well past
// Number.MAX_SAFE_INTEGER, so subtracting two of them as Numbers rounds each to
// the nearest ~512 ns before the subtraction. It would not change this verdict —
// the margin here is 500 ms against 1 ms — but an assertion should not be built
// on arithmetic that is only accurate enough by luck. `timingViolations` in
// canonical.mjs does the same thing for the same reason.
const durationMs = (s) => Number(BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano)) / 1e6;
const isSleepQuery = (s) => s.name === "query SELECT" && s.attributes["db.collection.name"] === undefined;

/** The named server span of a fan-out branch — relay-go's, not the browser's `GET`. */
const branch = (f, name) => f.find((s) => s.name === name && s.resource["service.name"] === "relay-go");

const slowBranch = forests.map((f) => {
  const byId = new Map(f.map((s) => [s.spanId, s]));
  const descendsFrom = (s, name) => {
    for (let p = s.parentSpanId ? byId.get(s.parentSpanId) : null; p; p = p.parentSpanId ? byId.get(p.parentSpanId) : null)
      if (p.name === name) return true;
    return false;
  };
  const branches = Object.fromEntries(FANOUT.map((n) => [n, branch(f, n)]));
  return {
    sleeps: f.filter(isSleepQuery).length,
    sleepsUnderSlow: f.filter((s) => isSleepQuery(s) && descendsFrom(s, SLOW)).length,
    durations: Object.fromEntries(
      Object.entries(branches).map(([n, s]) => [n, s ? durationMs(s) : null]),
    ),
  };
});

const missingSleep = slowBranch.filter((r) => r.sleepsUnderSlow !== 1);
check(
  missingSleep.length === 0,
  `the slow query runs exactly once under ${SLOW}, in ${RUNS}/${RUNS} runs`,
  missingSleep.length
    ? `${missingSleep.length} run(s) did not: ` +
      missingSleep.slice(0, 5).map((r) => `${r.sleepsUnderSlow} under the route (${r.sleeps} in the trace)`).join("; ")
    : "",
);

// Slowest of the three, not "slower than a constant". The fixture's 500 ms sleep
// is ~two orders of magnitude above the other branches (measured: 504-541 ms
// against 1-37 ms), so an ordering comparison carries the same signal as a
// threshold with nothing to tune and nothing to re-tune on a slower CI runner.
// A duration is also a difference of two readings from one clock, so this stays
// true under the skew that ADR-0008 says makes cross-process *ordering*
// unassertable.
const notSlowest = slowBranch.filter((r) => {
  const others = FANOUT.filter((n) => n !== SLOW).map((n) => r.durations[n]);
  return r.durations[SLOW] === null || others.some((d) => d === null || d >= r.durations[SLOW]);
});
check(
  notSlowest.length === 0,
  "and it is the slowest of the three fan-out branches, every run",
  notSlowest
    .slice(0, 5)
    .map((r) => FANOUT.map((n) => `${n.split("/").pop()}=${r.durations[n]?.toFixed(0) ?? "absent"}`).join(" "))
    .join("; "),
);

const slowMs = slowBranch.map((r) => r.durations[SLOW]).filter((d) => d !== null);
if (slowMs.length)
  console.log(
    `  slow branch ${Math.min(...slowMs).toFixed(0)}..${Math.max(...slowMs).toFixed(0)} ms across ${slowMs.length} runs`,
  );

// --- 4. absorbed warm-up, bounded rather than hashed ------------------------
//
// The count is what keeps connection-pool churn visible once the spans carrying
// it have been absorbed. It is deliberately outside the canonical form: it
// varies run to run by design, so comparing it would put back the
// non-determinism the collapse exists to remove.

console.log("\n4. absorbed warm-up spans stay within bounds");

const absorbed = canon.map((r) => r.absorbed.warmup);
const worst = Math.max(...absorbed);
const total = absorbed.reduce((a, b) => a + b, 0);
console.log(`  absorbed per interaction: max ${worst}, total ${total}, non-zero in ${absorbed.filter(Boolean).length}/${RUNS} runs`);
check(
  worst <= WARMUP_BOUND,
  `no interaction absorbed more than ${WARMUP_BOUND} warm-up spans`,
  `worst was ${worst} — a pool re-establishing connections on nearly every call`,
);

// --- 5. timing invariants --------------------------------------------------
//
// No tolerances: these are true in any correct trace or they are not.
//
// Asserted for SAME-PROCESS pairs only, and the reason is measured rather than
// assumed. Across a process boundary these timestamps come from two clocks that
// are not corrected yet — the browser runs on the host, `relay-go` in the Docker
// VM — and the offset between them drifts: over one 37-minute session the gap on
// the same parent/child pair slid from ~20 ms down to ~0.5 ms. Once the drift
// exceeds the real network latency the gap goes negative, which is how 3 of 159
// pairs came to show a child starting up to 0.20 ms before its parent.
//
// PRO-66's skew correction is now built, and it did NOT earn this assertion.
// The reason changed rather than went away: a corrected timestamp is an
// estimate, and its error — measured at up to ~12 ms per pair, from a ~23 ms
// spread in the per-batch offsets — is larger than the 2-8 ms gap the invariant
// would be resolving. Both candidate assertions flaked. See ADR-0008.
//
// So the cross-process gap is still REPORTED here and not judged, and these
// spans are the UNCORRECTED ones by design: this file reads the raw sink, which
// records what the SDKs emitted. `skew.test.mjs` drives the corrected sink and
// reports the same distribution after correction. The pair of numbers is the
// point — this one is what the clocks did, that one is what correction made of
// them.

console.log("\n5. timing invariants");

const violations = forests.flatMap((f) => timingViolations(f));
const sameProcess = violations.filter((v) => !v.crossService);

check(
  sameProcess.length === 0,
  `no same-process timing violations across ${spans.length} spans`,
  sameProcess.slice(0, 5).map((v) => `${v.kind}: ${v.parent} -> ${v.child}`).join("; "),
);

// The child-longer-than-parent half holds across the boundary too: a duration is
// a difference of two readings from the SAME clock, so skew cancels out of it.
// Only the ordering half is unjudgeable, so only that half is withheld.
check(
  violations.filter((v) => v.crossService && v.kind === "child-longer-than-parent").length === 0,
  "no child outlives its parent, across process boundaries too — a duration is skew-free",
);

const crossGaps = [];
for (const f of forests) {
  const byId = new Map(f.map((s) => [s.spanId, s]));
  for (const s of f) {
    const p = s.parentSpanId ? byId.get(s.parentSpanId) : null;
    if (!p || p.resource["service.name"] === s.resource["service.name"]) continue;
    crossGaps.push((Number(s.startTimeUnixNano) - Number(p.startTimeUnixNano)) / 1e6);
  }
}
const negative = crossGaps.filter((g) => g < 0);
console.log(
  `  ---- cross-process start gaps, UNCORRECTED — reported, not asserted (ADR-0008):\n` +
    `       ${crossGaps.length} pairs, ${negative.length} negative` +
    (crossGaps.length
      ? `, range ${Math.min(...crossGaps).toFixed(2)}..${Math.max(...crossGaps).toFixed(2)} ms`
      : ""),
);

console.log("");
if (failures.length) {
  console.error(`FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`determinism: ${RUNS} interactions, one canonical forest, no timing violations`);
