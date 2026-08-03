/**
 * The identity half of the contract — the harness's field, and nobody else's.
 *
 * Each SDK applies `disposition` before export. Only this tier reads
 * `identity`, because canonicalization happens in exactly one place (PRO-74),
 * over spans from every service, so no SDK ever computes a hash.
 *
 * PRO-74 builds the canonicalizer. What is assertable before it exists is the
 * property it depends on: that projecting a span onto its identity attributes
 * absorbs the variation that is legitimate and preserves the variation that is
 * not. If that is wrong, the Merkle hashes built on top of it are wrong in a way
 * that reads as SDK non-determinism.
 *
 * Needs no stack and no browser — it is a pure function over checked-in JSON,
 * which is why it is `test` and not `test:e2e`.
 */
import { applySpan } from "@weft/contract";
import { contract } from "@weft/contract/fixtures";

const c = await contract();

const failures = [];
const check = (ok, label, detail = "") =>
  ok ? console.log(`  PASS  ${label}`) : failures.push(`${label}${detail ? " — " + detail : ""}`);

/** The identity projection, as a stable string. This is PRO-74's node key input. */
const identityOf = (scope, attributes) => {
  const { identity, wire } = applySpan(c, { scope, attributes });
  for (const k of Object.keys(identity)) {
    if (!(k in wire)) failures.push(`identity key ${k} is absent from wire`);
  }
  return JSON.stringify(Object.entries(identity).sort(([a], [b]) => (a < b ? -1 : 1)));
};

const PG = "github.com/exaring/otelpgx";
const HTTP = "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp";
const FETCH = "@opentelemetry/instrumentation-fetch";
const WEFT = "@weft/browser";

const query = (extra) => ({
  "db.system.name": "postgresql",
  "db.namespace": "demo",
  "db.operation.name": "SELECT",
  "server.address": "postgres",
  "server.port": "5432",
  "user.name": "postgres",
  ...extra,
});

console.log("\nlegitimate variation must NOT move identity\n");

// The one PRO-63 tripped over. Identical interactions return different row
// counts as soon as the seed data changes; if that reached identity, the
// canonical form would encode the database contents and the gate could never
// pass across a reseed.
check(
  identityOf(PG, query({ "pgx.rows_affected": "7" })) ===
    identityOf(PG, query({ "pgx.rows_affected": "99" })),
  "pgx.rows_affected does not move identity",
);

// Dev is localhost, production is not. The same trace shape has to canonicalize
// equal in both or the golden is deployment-specific.
check(
  identityOf(HTTP, { "http.request.method": "GET", "url.path": "/api/orders", "server.address": "localhost", "url.scheme": "http" }) ===
    identityOf(HTTP, { "http.request.method": "GET", "url.path": "/api/orders", "server.address": "api.example.com", "url.scheme": "https" }),
  "server.address and url.scheme do not move identity",
);

// The database half of the same argument, moved out of identity by PRO-77.
// `demo` is a dev database name; production's is not, and a golden that encodes
// it fails on a difference that is not one. Measured over a live run it was also
// constant across all 189 otelpgx spans, so it discriminated nothing while it
// was in the identity set — it added a constant to every hash.
check(
  identityOf(PG, query({ "db.namespace": "demo", "db.query.text": "SELECT * FROM orders" })) ===
    identityOf(PG, query({ "db.namespace": "demo_prod", "db.query.text": "SELECT * FROM orders" })),
  "db.namespace does not move identity",
);

// Ephemeral ports and response sizes are 1:1 with spans in the captured run.
check(
  identityOf(HTTP, { "http.request.method": "GET", "url.path": "/api/orders", "network.peer.port": "16677", "http.response.body.size": "456" }) ===
    identityOf(HTTP, { "http.request.method": "GET", "url.path": "/api/orders", "network.peer.port": "51244", "http.response.body.size": "402" }),
  "ephemeral port and body size do not move identity",
);

// The whole point of the url-route builtin: two users' record ids are the same
// route. Unmasked, this is the failure the contract's own description warns
// about — a record id in the identity set, and a gate that can never pass.
check(
  identityOf(FETCH, { "http.request.method": "GET", "url.full": "http://api/orders/42" }) ===
    identityOf(FETCH, { "http.request.method": "GET", "url.full": "http://api/orders/43" }),
  "path identifiers are masked out of identity",
);

check(
  identityOf(FETCH, { "http.request.method": "GET", "url.full": "http://api/orders?since=1" }) ===
    identityOf(FETCH, { "http.request.method": "GET", "url.full": "http://api/orders?since=2" }),
  "query strings do not move identity",
);

// PRO-65's xpath-mask, from the identity side, and the reason that issue called
// this its most valuable output. Two users clicking "their" order used to
// produce two different canonical forms — so the markup's record id was not just
// a leak, it was a guarantee that no golden forest could ever match a rerun.
// Masking fixes both at once.
const click = (xpath) => ({
  "weft.interaction": true,
  event_type: "click",
  target_element: "BUTTON",
  target_xpath: xpath,
  "url.full": "http://app/",
});
check(
  identityOf(WEFT, click('//*[@id="order-42"]/span[1]')) ===
    identityOf(WEFT, click('//*[@id="order-43"]/span[1]')),
  "record ids in markup do not move identity",
);

console.log("\nreal variation MUST move identity\n");

check(
  identityOf(FETCH, { "http.request.method": "GET", "url.full": "http://api/orders" }) !==
    identityOf(FETCH, { "http.request.method": "GET", "url.full": "http://api/customers" }),
  "different routes are distinguishable",
);

// A run that 500s is genuinely a different tree from one that 200s.
check(
  identityOf(HTTP, { "http.request.method": "GET", "url.path": "/api/orders", "http.response.status_code": "200" }) !==
    identityOf(HTTP, { "http.request.method": "GET", "url.path": "/api/orders", "http.response.status_code": "500" }),
  "status code is distinguishable",
);

// PRO-61's markers. A forest containing an abandonment differs from one without.
check(
  identityOf(FETCH, { "http.request.method": "GET", "url.full": "http://api/x" }) !==
    identityOf(FETCH, { "http.request.method": "GET", "url.full": "http://api/x", "weft.abandoned": true }),
  "an abandoned span is distinguishable from a completed one",
);

// Clicking button A is not clicking button B. The other half of the masking
// trade: structure and stable names survive, so the gate keeps the discriminating
// power it exists for. Only id-shaped components are absorbed.
check(
  identityOf(WEFT, click('//*[@id="a"]')) !== identityOf(WEFT, click('//*[@id="b"]')),
  "different click targets are distinguishable",
);
check(
  identityOf(WEFT, click('//*[@id="order-42"]/span[1]')) !==
    identityOf(WEFT, click('//*[@id="invoice-42"]/span[1]')),
  "masking absorbs the id and keeps the name — order is not invoice",
);

// The scope override, from the identity side: the interaction root's url.full
// is a page and must not collide with a fetch span's route.
check(
  identityOf(WEFT, { "weft.interaction": true, event_type: "click", target_element: "BUTTON", target_xpath: "//x", "url.full": "http://app/orders" }) !==
    identityOf(FETCH, { "http.request.method": "GET", "url.full": "http://app/orders" }),
  "an interaction root and a fetch to the same URL are distinguishable",
);

// PRO-77, and the assertion this file previously pinned INVERTED. Until the
// sql-table builtin existed, two entirely different queries projected to the
// same identity and the canonical form encoded only how many queries ran. The
// derived table is what discriminates them.
check(
  identityOf(PG, query({ "db.query.text": "SELECT * FROM orders" })) !==
    identityOf(PG, query({ "db.query.text": "SELECT * FROM customers" })),
  "queries against different tables are distinguishable",
);

console.log("\nthe sql-table bound, asserted rather than described\n");

// The other half, and the reason raw SQL could never have been the identity
// input: the same query with different parameters is the same work. If literals
// moved identity, no golden could survive a reseed — the same failure
// pgx.rows_affected would have caused.
check(
  identityOf(PG, query({ "db.query.text": "SELECT * FROM orders WHERE id = 42" })) ===
    identityOf(PG, query({ "db.query.text": "SELECT * FROM orders WHERE id = 43" })),
  "literals in a statement do not move identity",
);

// A literal that CONTAINS a convincing FROM clause, placed BEFORE the real one.
// The leak guard from the identity side: a scanner that tokenized literal
// contents anchors on the fake clause, so a user-supplied string lands in
// db.collection.name — kept, identity-bearing — and these two come apart.
//
// The exact shape is load-bearing, which was established by planting the
// mutation rather than by reading the code. Put the literal in a WHERE clause
// and the real FROM is found first, so the broken scanner still answers
// `orders`. Put a comma after the alias and the broken scanner declines instead.
// Both variants pass while the tokenizer is broken.
check(
  identityOf(PG, query({ "db.query.text": "SELECT 'x FROM secrets' AS note FROM orders" })) ===
    identityOf(PG, query({ "db.query.text": "SELECT 'y FROM billing' AS note FROM orders" })),
  "a literal containing a FROM clause does not reach identity",
);

// The stated ceiling, asserted so it is measured rather than claimed. Joins
// decline, so multi-table query spans remain identical in canonical form. This
// is the accepted trade from PRO-77, not a defect — if it ever fails, the parser
// grew reach and this file should say so deliberately.
check(
  identityOf(PG, query({ "db.query.text": "SELECT * FROM orders JOIN customers ON customers.id = orders.customer_id" })) ===
    identityOf(PG, query({ "db.query.text": "SELECT * FROM invoices JOIN payments ON payments.id = invoices.payment_id" })),
  "multi-table queries STILL collapse — the declared sql-table ceiling",
  "if this failed the parse got broader; that is a decision, so update this assertion on purpose",
);

console.log("\ndeterminism — the same statement always projects the same way\n");

// PRO-77's gate, in the form that is actually testable. A pure function is
// trivially stable across repeated calls; what is NOT trivial is stability
// across attribute insertion order, because the Go implementation iterates a map
// and Go randomises map iteration deliberately. `apply` sorts its keys for
// exactly this reason. Building the same span with its keys in a different order
// is what would catch that sort being dropped.
const CORPUS = [
  "SELECT id, customer_id, total_cents, status FROM orders ORDER BY id LIMIT 20",
  "SELECT count(*) FROM customers",
  "SELECT COALESCE(sum(total_cents), 0) FROM orders WHERE status = 'paid'",
  "SELECT pg_sleep(0.5)",
  "UPDATE orders SET status = 'paid' WHERE id = $1",
  "SELECT * FROM public.orders",
  'SELECT * FROM "Orders"',
  "WITH recent AS (SELECT * FROM orders) SELECT * FROM recent",
];

const reversed = (o) => Object.fromEntries(Object.entries(o).reverse());
let unstable = 0;
for (const sql of CORPUS) {
  const attrs = query({ "db.query.text": sql });
  const first = identityOf(PG, attrs);
  if (first !== identityOf(PG, attrs)) unstable++;
  if (first !== identityOf(PG, reversed(attrs))) unstable++;
}
check(
  unstable === 0,
  `every statement in the corpus projects identically on re-application and under reordering (${CORPUS.length} statements)`,
  `${unstable} projections moved`,
);

console.log("");
if (failures.length) {
  console.error(`FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("identity projection: all checks passed");
