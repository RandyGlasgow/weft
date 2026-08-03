/**
 * The canonicalizer's properties, asserted over synthetic spans (PRO-74).
 *
 * A pure function over hand-built spans, so it needs no stack and runs in
 * `make test` — same reasoning as `identity.test.mjs`. The end-to-end half, which
 * fires the real interaction N times and compares real forests, is
 * `determinism.test.mjs` and needs `make dev`.
 *
 * These are the properties the two green gates rest on. If a gate goes red, read
 * this file's result first: a canonicalizer that lost the recursive child hash,
 * or the sibling sort, or the span name, fails here in a way that is legible,
 * where the same defect at the gate reads only as "the SDK is non-deterministic".
 */
import { canonicalize, timingViolations, WARMUP_BOUND } from "./canonical.mjs";
import { contract } from "@weft/contract/fixtures";

const c = await contract();

const failures = [];
const check = (ok, label, detail = "") =>
  ok
    ? console.log(`  PASS  ${label}`)
    : (console.log(`  FAIL  ${label}`), failures.push(`${label}${detail ? " — " + detail : ""}`));

// --- span builders ---------------------------------------------------------
//
// Volatile by construction: every builder invents its own ids and timestamps, so
// any assertion that two forests are equal is also an assertion that ids and
// times stayed out of the hash.

let seq = 0;
const id = () => String(++seq).padStart(16, "0");

const PG = "github.com/exaring/otelpgx";
const HTTP = "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp";

/** A span. `children` are built with this span as their parent. */
const span = (name, { scope = PG, service = "relay-go", attributes = {}, kind = 3, start = 0, end = 100, children = [] } = {}) => {
  const spanId = id();
  return [
    {
      spanId,
      parentSpanId: null,
      name,
      kind,
      scope,
      resource: { "service.name": service },
      attributes,
      startTimeUnixNano: String(1_000_000_000 + start),
      endTimeUnixNano: String(1_000_000_000 + end),
    },
    ...children.flat().map((ch) => (ch.parentSpanId === null ? { ...ch, parentSpanId: spanId } : ch)),
  ];
};

/** The otelpgx attribute set, as it actually arrives — see the live sink. */
const q = (extra = {}) => ({
  "db.system.name": "postgresql",
  "db.namespace": "demo",
  "db.operation.name": "SELECT",
  "server.address": "postgres",
  "server.port": "5432",
  "user.name": "postgres",
  ...extra,
});

const hashes = (spans) => canonicalize(spans, c).roots;
const same = (a, b) => JSON.stringify(hashes(a)) === JSON.stringify(hashes(b));

// --- 1. the node key -------------------------------------------------------

console.log("\n1. the node key: what must and must not move a hash");

check(
  same(span("query SELECT orders", { attributes: q() }), span("query SELECT orders", { attributes: q() })),
  "identical spans canonicalize equal despite different ids and timestamps",
);

// The volatile set the description names, made explicit rather than implied by
// the builder. A forest whose spans all ran an hour later is the same forest.
check(
  same(
    span("query SELECT orders", { attributes: q(), start: 0, end: 100 }),
    span("query SELECT orders", { attributes: q(), start: 9_000_000, end: 9_000_500 }),
  ),
  "start, end and duration do not move the hash",
);

check(
  same(
    span("query SELECT orders", { attributes: q({ "pgx.rows_affected": "7" }) }),
    span("query SELECT orders", { attributes: q({ "pgx.rows_affected": "99" }) }),
  ),
  "a non-identity attribute does not move the hash",
);

check(
  !same(
    span("query SELECT orders", { attributes: q({ "db.query.text": "SELECT * FROM orders" }) }),
    span("query SELECT customers", { attributes: q({ "db.query.text": "SELECT * FROM customers" }) }),
  ),
  "an identity attribute does move the hash",
);

// Attribute insertion order. The Go implementation iterates a map and Go
// randomises that deliberately; `identity.test.mjs` asserts the projection is
// stable under reordering, and this asserts the hash built on it is too.
const attrsInOrder = q({ "db.query.text": "SELECT * FROM orders" });
check(
  same(
    span("query SELECT orders", { attributes: attrsInOrder }),
    span("query SELECT orders", { attributes: Object.fromEntries(Object.entries(attrsInOrder).reverse()) }),
  ),
  "attribute insertion order does not move the hash",
);

// PRO-77's finding, and the reason the key is not attributes-alone. Once
// `pgx.prepare_stmt.name` is dropped, a prepare span's identity set is
// byte-identical to its query span's — otelpgx sets db.query.text on both paths.
// The NAME is the only thing left separating them. An attributes-only key merges
// these two silently and the gate never notices.
check(
  !same(
    span("query SELECT orders", { attributes: q({ "db.query.text": "SELECT * FROM orders" }) }),
    span("prepare SELECT orders", { attributes: q({ "db.query.text": "SELECT * FROM orders" }) }),
  ),
  "span name discriminates spans whose identity attributes are identical (prepare vs query)",
);

// PRO-76 runs one binary as several hops; contract.json's note on service.name
// says each must report a distinct name "or they collapse into one node". This
// is that note as an assertion.
//
// Nothing in the node key names `service.name`. It discriminates because the
// contract classifies it identity-bearing and the key folds in the resource
// projection — so this assertion tests the contract wiring, not a hardcoded
// field. Naming it explicitly as well survived every mutation, which is how the
// redundancy was found.
check(
  !same(
    span("GET /api/orders", { scope: HTTP, service: "relay-go", attributes: { "http.request.method": "GET", "url.path": "/api/orders" } }),
    span("GET /api/orders", { scope: HTTP, service: "relay-node", attributes: { "http.request.method": "GET", "url.path": "/api/orders" } }),
  ),
  "service.name discriminates the same span emitted by two hops (PRO-76)",
);

// Span kind is structural rather than an attribute, so the identity projection
// cannot see it. A client span and the server span it caused carry the same
// route and can carry the same name; without kind in the key, one hop of
// PRO-76's chain is indistinguishable from the next.
check(
  !same(
    span("GET /api/orders", { scope: HTTP, kind: 3, attributes: { "http.request.method": "GET", "url.path": "/api/orders" } }),
    span("GET /api/orders", { scope: HTTP, kind: 2, attributes: { "http.request.method": "GET", "url.path": "/api/orders" } }),
  ),
  "span kind discriminates a client span from the server span it caused",
);

// --- 2. the forest, not the tree -------------------------------------------

console.log("\n2. the forest: root count is part of the canonical form");

const oneRoot = span("click", { service: "web", children: [span("GET", { service: "web" })] });
const twoRoots = [...span("click", { service: "web" }), ...span("GET", { service: "web" })];
check(!same(oneRoot, twoRoots), "one root with a child is not two roots");
check(hashes(twoRoots).length === 2, "a two-root forest reports two root hashes", `saw ${hashes(twoRoots).length}`);

// Roots are a sorted multiset, so the order they were emitted in is not signal.
check(
  same(twoRoots, [...span("GET", { service: "web" }), ...span("click", { service: "web" })]),
  "root order does not move the canonical form",
);

// Two identical roots is not one root: a multiset, not a set.
check(
  !same(span("click", { service: "web" }), [...span("click", { service: "web" }), ...span("click", { service: "web" })]),
  "two identical roots differ from one — the forest is a multiset, not a set",
);

// --- 3. the recursive child hash -------------------------------------------
//
// The description calls this load-bearing, and it is: with a node-local key, two
// siblings sharing identity attributes but holding different subtrees give the
// sibling sort nothing to order by. This is that failure, made concrete.

console.log("\n3. the recursive child hash");

const twoGetsDifferentChildren = span("click", {
  service: "web",
  children: [
    span("GET", { service: "web", children: [span("query SELECT orders", { attributes: q({ "db.query.text": "SELECT * FROM orders" }) })] }),
    span("GET", { service: "web", children: [span("query SELECT customers", { attributes: q({ "db.query.text": "SELECT * FROM customers" }) })] }),
  ],
});
const twoGetsSameChildren = span("click", {
  service: "web",
  children: [
    span("GET", { service: "web", children: [span("query SELECT orders", { attributes: q({ "db.query.text": "SELECT * FROM orders" }) })] }),
    span("GET", { service: "web", children: [span("query SELECT orders", { attributes: q({ "db.query.text": "SELECT * FROM orders" }) })] }),
  ],
});
check(
  !same(twoGetsDifferentChildren, twoGetsSameChildren),
  "two identical siblings with different subtrees differ from two with the same subtree",
);

// The other half: sibling order is not signal even when the siblings differ.
// Concurrent fan-out completes in any order, and that is legal.
check(
  same(
    twoGetsDifferentChildren,
    span("click", {
      service: "web",
      children: [
        span("GET", { service: "web", children: [span("query SELECT customers", { attributes: q({ "db.query.text": "SELECT * FROM customers" }) })] }),
        span("GET", { service: "web", children: [span("query SELECT orders", { attributes: q({ "db.query.text": "SELECT * FROM orders" }) })] }),
      ],
    }),
  ),
  "sibling order does not move the hash, even when the siblings differ",
);

// Depth is signal: the same three spans in a chain are not the same as a
// fan-out. Each span carries a distinct identity, which is what makes this a
// test of tree SHAPE rather than of the collapse rule — see the ceiling below.
const A = { attributes: q({ "db.query.text": "SELECT * FROM orders" }) };
const B = { attributes: q({ "db.query.text": "SELECT * FROM customers" }) };
const C = { attributes: q({ "db.query.text": "SELECT * FROM invoices" }) };
check(
  !same(
    span("a", { ...A, children: [span("b", { ...B, children: [span("c", C)] })] }),
    span("a", { ...A, children: [span("b", B), span("c", C)] }),
  ),
  "a chain is not a fan-out — tree shape is part of the hash",
);

// The second declared ceiling, found by this test failing rather than by
// reading the code. A span carrying NO identity-bearing attributes projects to
// the empty identity — and so does its parent, if that parent is equally
// uninstrumented. The collapse rule cannot tell those apart from a warm-up
// artifact, so an uninstrumented subtree folds away and the canonicalizer is
// blind to its shape.
//
// Nothing in the fixtures hits this: every real span carries at least
// `service.name`, which is identity-bearing, so two spans only collide when they
// are in the same service AND both contribute nothing else. Recorded because
// it is the shape a future instrumentation gap would take — a subtree that
// silently stops being compared rather than one that goes red.
check(
  same(
    span("outer", { attributes: {}, children: [span("inner", { attributes: {}, children: [span("innermost", { attributes: {} })] })] }),
    span("outer", { attributes: {} }),
  ),
  "an uninstrumented subtree collapses entirely — the declared identity-free ceiling",
  "if this failed the rule grew a guard; that is a decision, so update this assertion on purpose",
);

// --- 4. warm-up collapse ---------------------------------------------------
//
// The measured defect: 12 identical interactions produced 5 distinct forests,
// and the whole difference was `prepare` spans (0..5 per run) and `connect`
// (0..2). A prepare is a LEAF CHILD of the query it prepares, and after PRO-77 it
// carries that query's exact identity set — it says only "this call also had to
// do first-time setup". It is a cache-miss artifact, and it is absorbed.
//
// The rule is deliberately name-free: a leaf child whose identity projection
// equals its parent's carries nothing its parent does not already carry. Nothing
// here knows what pgx is.

console.log("\n4. warm-up collapse: a leaf that repeats its parent's identity");

const queryAttrs = q({ "db.query.text": "SELECT * FROM orders" });
const withPrepare = span("query SELECT orders", {
  attributes: queryAttrs,
  children: [span("prepare SELECT orders", { attributes: queryAttrs })],
});
const withoutPrepare = span("query SELECT orders", { attributes: queryAttrs });

check(same(withPrepare, withoutPrepare), "a prepare span does not change the canonical form of its query");
check(
  canonicalize(withPrepare, c).absorbed.warmup === 1 && canonicalize(withoutPrepare, c).absorbed.warmup === 0,
  "the collapse is counted rather than silent",
  `saw ${canonicalize(withPrepare, c).absorbed.warmup} and ${canonicalize(withoutPrepare, c).absorbed.warmup}`,
);

// The count is what keeps pool churn visible after the spans stop being. It is
// reported and bounded, never hashed — it varies 0..8 run to run by design, so
// hashing it would put the thing we are absorbing back into the gate.
check(
  same(withPrepare, withoutPrepare) && canonicalize(withPrepare, c).absorbed.warmup !== canonicalize(withoutPrepare, c).absorbed.warmup,
  "the absorbed count is reported OUTSIDE the hash",
);

// A leaf that says something new is real work and stays.
check(
  !same(
    span("GET /api/orders", { scope: HTTP, attributes: { "http.request.method": "GET", "url.path": "/api/orders" }, children: [span("query SELECT orders", { attributes: queryAttrs })] }),
    span("GET /api/orders", { scope: HTTP, attributes: { "http.request.method": "GET", "url.path": "/api/orders" } }),
  ),
  "a leaf whose identity differs from its parent's is NOT absorbed",
);

// Repeats matter, and this is the assertion that keeps them mattering. The
// interaction really does run `query SELECT orders` five times; a rule that
// collapsed identical SIBLINGS would erase that. Collapse is parent-to-child
// only, and never sibling-to-sibling.
check(
  !same(
    span("GET /api/orders", { scope: HTTP, attributes: { "http.request.method": "GET", "url.path": "/api/orders" }, children: [span("query SELECT orders", { attributes: queryAttrs })] }),
    span("GET /api/orders", { scope: HTTP, attributes: { "http.request.method": "GET", "url.path": "/api/orders" }, children: [span("query SELECT orders", { attributes: queryAttrs }), span("query SELECT orders", { attributes: queryAttrs })] }),
  ),
  "identical SIBLINGS are never collapsed — running a query twice is not running it once",
);

// A node with its own subtree is not an artifact, whatever its identity says.
const notALeaf = span("query SELECT orders", {
  attributes: queryAttrs,
  children: [
    span("prepare SELECT orders", {
      attributes: queryAttrs,
      children: [span("GET /api/orders", { scope: HTTP, attributes: { "http.request.method": "GET", "url.path": "/api/orders" } })],
    }),
  ],
});
check(canonicalize(notALeaf, c).absorbed.warmup === 0, "a child with its own children is NOT absorbed", `saw ${canonicalize(notALeaf, c).absorbed.warmup}`);

// A whole chain of artifacts absorbs, not just the innermost: `connect` under a
// `prepare` under a `query` leaves only the query. This pins the recursion being
// bottom-up — absorb top-down and the middle node is still holding a child when
// its parent looks at it, so the chain only loses its tip.
const chain = span("query SELECT orders", {
  attributes: queryAttrs,
  children: [span("prepare SELECT orders", { attributes: queryAttrs, children: [span("connect", { attributes: queryAttrs })] })],
});
check(same(chain, withoutPrepare), "a chain of warm-up artifacts absorbs whole, not one level");
check(canonicalize(chain, c).absorbed.warmup === 2, "and counts every span it absorbed", `saw ${canonicalize(chain, c).absorbed.warmup}`);

// The stated ceiling, asserted rather than described — house style from
// identity.test.mjs. A genuinely recursive call whose child repeats the parent
// exactly IS absorbed, because nothing in the span distinguishes it from a
// warm-up artifact. Real recursion would need a name-differs guard, which would
// be a decision; if this assertion ever fails, someone made it on purpose.
const recursive = span("GET /api/orders", {
  scope: HTTP,
  attributes: { "http.request.method": "GET", "url.path": "/api/orders" },
  children: [span("GET /api/orders", { scope: HTTP, attributes: { "http.request.method": "GET", "url.path": "/api/orders" } })],
});
check(
  canonicalize(recursive, c).absorbed.warmup === 1,
  "a self-recursive leaf IS absorbed — the declared collapse ceiling",
  "if this failed the rule grew a guard; that is a decision, so update this assertion on purpose",
);

check(typeof WARMUP_BOUND === "number" && WARMUP_BOUND > 0, "a warm-up bound is exported for the gate to assert against");

// --- 5. timing invariants --------------------------------------------------
//
// Deterministic and unflakeable: no tolerances anywhere. A tolerance would turn
// a correctness test into a flaky-test tuning exercise and would conflate
// structural non-determinism with a performance regression.

console.log("\n5. timing invariants");

const clean = span("parent", { start: 0, end: 1000, children: [span("child", { start: 100, end: 900 })] });
check(timingViolations(clean).length === 0, "a well-formed tree has no violations", JSON.stringify(timingViolations(clean)));

const longChild = span("parent", { start: 0, end: 100, children: [span("child", { start: 0, end: 500 })] });
check(
  timingViolations(longChild).some((v) => v.kind === "child-longer-than-parent"),
  "a child longer than its parent is a violation",
);

const earlyChild = span("parent", { start: 100, end: 1000, children: [span("child", { start: 50, end: 900 })] });
check(
  timingViolations(earlyChild).some((v) => v.kind === "child-starts-before-parent"),
  "a child starting before its parent is a violation",
);

// PRO-66's assertion. Within one process a negative gap is a bug in the tracer;
// across two it is clock skew, and the two want different fixes — so the
// violation says which it is rather than leaving the reader to work it out.
const skewed = span("parent", { service: "web", start: 100, end: 1000, children: [span("child", { service: "relay-go", start: 50, end: 900 })] });
check(
  timingViolations(skewed).some((v) => v.kind === "child-starts-before-parent" && v.crossService === true),
  "a negative gap across a process boundary is reported as cross-service (PRO-66)",
);
check(
  timingViolations(earlyChild).every((v) => v.crossService === false),
  "and a negative gap inside one process is not",
);

// Equality is legal at both bounds: a child may exactly fill its parent, and a
// zero-duration span is what PRO-62 gives a click that started no request.
const exact = span("parent", { start: 0, end: 1000, children: [span("child", { start: 0, end: 1000 })] });
check(timingViolations(exact).length === 0, "a child exactly filling its parent is not a violation");
const zero = span("click", { service: "web", start: 0, end: 0 });
check(timingViolations(zero).length === 0, "a zero-duration childless root is not a violation (PRO-62)");

console.log("");
if (failures.length) {
  console.error(`FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("canonicalizer: all checks passed");
