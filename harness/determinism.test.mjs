/**
 * The two green gates (PRO-74): mutual equality and timing invariants.
 *
 * Fires the canonical interaction N times against a live stack, canonicalizes
 * each resulting forest, and asserts they are all the same forest. This is the
 * assertion PRO-63 wants and it lands one step before the golden exists — mutual
 * equality needs only the canonicalizer, so there is never a state in this
 * project with no working determinism assertion.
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

// --- 1. no interaction fragmented ------------------------------------------
//
// The canonical form counts roots, so a fragmented interaction would already
// show up as a forest diff below. This asserts it directly anyway, because the
// grouping used here is by trace id: a run that split across two traces would be
// filed as two separate forests rather than as one forest with two roots, and
// the diff would be a count mismatch rather than the shape mismatch it really
// is. Asserting it here keeps that legible.

console.log("1. one interaction, one trace");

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
check(
  canon.length > 0 && JSON.stringify(canon[0].roots) !== JSON.stringify(canonicalize([], c).roots),
  "and that forest is not the empty one — the gate can still fail",
);

// --- 3. absorbed warm-up, bounded rather than hashed ------------------------
//
// The count is what keeps connection-pool churn visible once the spans carrying
// it have been absorbed. It is deliberately outside the canonical form: it
// varies run to run by design, so comparing it would put back the
// non-determinism the collapse exists to remove.

console.log("\n3. absorbed warm-up spans stay within bounds");

const absorbed = canon.map((r) => r.absorbed.warmup);
const worst = Math.max(...absorbed);
const total = absorbed.reduce((a, b) => a + b, 0);
console.log(`  absorbed per interaction: max ${worst}, total ${total}, non-zero in ${absorbed.filter(Boolean).length}/${RUNS} runs`);
check(
  worst <= WARMUP_BOUND,
  `no interaction absorbed more than ${WARMUP_BOUND} warm-up spans`,
  `worst was ${worst} — a pool re-establishing connections on nearly every call`,
);

// --- 4. timing invariants --------------------------------------------------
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

console.log("\n4. timing invariants");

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
