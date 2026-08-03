/**
 * The forest canonicalizer (PRO-74) — the determinism gate's measuring
 * instrument.
 *
 * The unit under test is every span an interaction emitted: a forest, not the
 * largest tree. Canonical form is a **sorted multiset of root hashes**, so a run
 * that produced three roots is a different canonical forest from one that
 * produced one, by construction, rather than by an assertion someone has to
 * remember to write.
 *
 * This tier is the only consumer of the contract's `identity` field. Each SDK
 * applies `disposition` before export; canonicalization happens here, once, over
 * spans from every service — so no SDK ever computes a hash. Don't move that
 * seam.
 *
 * Pure: no I/O, no stack, no clock. `sink.mjs` does the reading.
 */
import { createHash } from "node:crypto";
import { applyResource, applySpan } from "@weft/contract";

/**
 * The most warm-up spans one interaction may absorb before the gate calls it
 * churn rather than warm-up.
 *
 * Measured on the live stack: 12 identical interactions absorbed
 * `[10,4,0,0,0,3,3,0,0,0,0,0]`. It is not monotonic — runs 6 and 7 saw prepares
 * again after three clean runs — because pgx prepares once per (statement,
 * connection) and the pool recycles connections underneath. So "the tail must be
 * zero" would flake; a ceiling is the honest assertion.
 *
 * This is a churn detector, not a tight fit. It is set well above the observed
 * maximum on purpose: a run that trips it has a pool re-establishing connections
 * on nearly every call, which is the 3 a.m. signal PRO-67 exists to protect and
 * the one thing collapsing these spans would otherwise hide.
 */
export const WARMUP_BOUND = 24;

const sha = (s) => createHash("sha256").update(s).digest("hex");

/**
 * A span's identity: the contract's identity projection over its attributes,
 * plus its resource's.
 *
 * `service.name` is the one identity-bearing resource attribute, and
 * contract.json's note says why it has to be here — PRO-76 runs one binary as
 * several hops, and each must report a distinct name or they collapse into one
 * node.
 */
const identityOf = (contract, span) => ({
  ...applyResource(contract, span.resource ?? {}).identity,
  ...applySpan(contract, { scope: span.scope, attributes: span.attributes ?? {} }).identity,
});

/** Identity as a stable string. Sorted: Go randomises map iteration. */
const identityKey = (contract, span) =>
  JSON.stringify(Object.entries(identityOf(contract, span)).sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * Group spans into trees. A root is a span whose parent is not in the set —
 * which covers both a span with no parent at all and one whose parent belongs to
 * a trace the slice did not capture. The gate wants both counted as roots: an
 * orphan is a fragmented interaction, and hiding it would hide the defect.
 */
export function buildForest(spans) {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const children = new Map();
  const roots = [];
  for (const s of spans) {
    if (s.parentSpanId && byId.has(s.parentSpanId)) {
      if (!children.has(s.parentSpanId)) children.set(s.parentSpanId, []);
      children.get(s.parentSpanId).push(s);
    } else {
      roots.push(s);
    }
  }
  const node = (s) => ({ span: s, children: (children.get(s.spanId) ?? []).map(node) });
  return roots.map(node);
}

/**
 * Absorb warm-up artifacts, bottom-up and to a fixed point.
 *
 * A **leaf** child whose identity projection equals its parent's carries no
 * information its parent does not already carry. That is the signature of a
 * cache miss — "this call also had to do first-time setup" — and it is what
 * makes an otherwise identical interaction produce a different forest.
 *
 * Measured: 12 identical clicks produced 5 distinct forests, and the entire
 * difference was `prepare` spans (0..5 per run) and `connect` (0..2). A `prepare`
 * is a leaf child of the query it prepares and, since PRO-77 put the derived
 * table in identity, carries that query's exact identity set. `connect` is a
 * leaf child of `pool.acquire` and carries its. Over 320 real spans this rule
 * absorbed exactly those 20 and nothing else.
 *
 * The rule is deliberately name-free: nothing here knows what pgx is, so it does
 * not rot when the instrumentation renames a span or another driver is added.
 *
 * Three bounds worth knowing, each pinned by an assertion in the test:
 *
 * - **Parent-to-child only, never sibling-to-sibling.** The interaction really
 *   does run `query SELECT orders` five times, and a rule that deduplicated
 *   identical siblings would erase that. Repeats are signal.
 * - **Leaves only.** A node holding a subtree is not an artifact whatever its
 *   own identity says.
 * - **A genuinely recursive call is absorbed too.** Nothing in a span
 *   distinguishes `GET /api/orders` calling itself from a warm-up artifact.
 *   Excluding it would need a name-differs guard, which is a decision rather
 *   than an oversight; the ceiling is asserted so that changing it is deliberate.
 *
 * Chains collapse whole — a `connect` under a `prepare` under a `query` absorbs
 * to just the query — and the bottom-up recursion is the entire reason. Children
 * are absorbed before their parent filters, so a node that is *going* to become a
 * leaf already is one by the time it is examined. No repeat pass is needed, and
 * an earlier version that looped to a fixed point here was dead code: removing
 * one child cannot change whether a sibling is a leaf, so the loop could never
 * run twice. It survived every mutation, which is what that looks like.
 */
function absorbWarmup(contract, nodes, counter) {
  return nodes.map((n) => {
    const kids = absorbWarmup(contract, n.children, counter);
    const key = identityKey(contract, n.span);
    const kept = kids.filter((k) => !(k.children.length === 0 && identityKey(contract, k.span) === key));
    counter.warmup += kids.length - kept.length;
    return { span: n.span, children: kept };
  });
}

/**
 * The Merkle node key: `hash(name + kind + identity + sorted(child hashes))`.
 *
 * `service.name` is not named here and does not need to be: `identityKey`
 * folds in the resource projection, and the contract marks `service.name` as the
 * one identity-bearing resource attribute. Naming it again in this tuple was
 * redundant — it survived every mutation, which is what redundant looks like —
 * so it is gone. The consequence is the right one: a service discriminates
 * because the contract says it is identity-bearing, not because this file
 * hardcoded it.
 *
 * The recursive child hash is load-bearing, and the description says why: with a
 * node-local key, two siblings that share identity attributes but hold different
 * subtrees give the sibling sort nothing to order by, and the comparison goes
 * ambiguous. Hashing children first gives a total order over siblings and reduces
 * deep-equality to comparing two root hashes.
 *
 * The span **name** is in the key and must stay there. After PRO-77 a `prepare`
 * span's identity set is byte-identical to its `query` span's — otelpgx sets
 * `db.query.text` on both paths, so both derive the same table — and the name is
 * the only thing separating them. Key on attributes alone and they merge
 * silently.
 *
 * Children are sorted, not ordered: a concurrent fan-out completes in any order,
 * and that is legal variation rather than non-determinism.
 */
function hashNode(contract, node) {
  const kids = node.children.map((k) => hashNode(contract, k)).sort();
  return sha(
    JSON.stringify([node.span.name, node.span.kind ?? null, identityKey(contract, node.span), kids]),
  );
}

/**
 * Canonicalize a forest.
 *
 * Returns `{ roots, absorbed }`. `roots` is the canonical form — a sorted
 * multiset of root hashes — and is what the mutual-equality gate compares.
 *
 * `absorbed` is reported **beside** the hash and never inside it. That is
 * deliberate: the count varies 0..8 run to run by design, so folding it into the
 * canonical form would put back exactly the non-determinism the collapse exists
 * to remove. Bounded rather than compared, it keeps connection-pool churn
 * visible after the spans carrying it have stopped existing — otherwise
 * collapsing them would blind the gate to the one signal PRO-67 was written to
 * protect.
 */
export function canonicalize(spans, contract) {
  const absorbed = { warmup: 0 };
  const forest = absorbWarmup(contract, buildForest(spans), absorbed);
  return { roots: forest.map((n) => hashNode(contract, n)).sort(), absorbed };
}

/**
 * The timing gate: invariants that hold in any correct trace, with no
 * tolerances anywhere.
 *
 * Tolerances are the thing to avoid here. A threshold turns a correctness test
 * into a flaky-test tuning exercise, and it conflates structural
 * non-determinism with a performance regression — two defects that want
 * completely different fixes. These three are true or they are not.
 *
 * Runs on **raw** spans, before collapse: a warm-up span's timing is still a
 * fact about the trace even once its structure has been absorbed.
 *
 * `crossService` separates PRO-66's case from a tracer bug. A child that starts
 * before its parent inside one process is a defect in the instrumentation; across
 * two processes it is clock skew, and skew is corrected at ingest rather than
 * fixed in the SDK.
 */
export function timingViolations(spans) {
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  const violations = [];
  for (const s of spans) {
    const p = s.parentSpanId ? byId.get(s.parentSpanId) : null;
    if (!p) continue;
    const crossService = (p.resource?.["service.name"] ?? null) !== (s.resource?.["service.name"] ?? null);
    const [cs, ce] = [BigInt(s.startTimeUnixNano), BigInt(s.endTimeUnixNano)];
    const [ps, pe] = [BigInt(p.startTimeUnixNano), BigInt(p.endTimeUnixNano)];
    if (cs < ps)
      violations.push({
        kind: "child-starts-before-parent",
        crossService,
        parent: p.name,
        child: s.name,
        gapMs: Number(ps - cs) / 1e6,
      });
    if (ce - cs > pe - ps)
      violations.push({
        kind: "child-longer-than-parent",
        crossService,
        parent: p.name,
        child: s.name,
        parentMs: Number(pe - ps) / 1e6,
        childMs: Number(ce - cs) / 1e6,
      });
  }
  return violations;
}
