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

console.log("\nknown gap — PRO-77\n");

// Documented, not desired. PRO-68 decided span name is canonical identity and
// db.collection.name is what restores discriminating power to query spans;
// otelpgx does not emit it, so today two entirely different queries project to
// the same identity. Asserted so that PRO-77 landing turns this red and whoever
// lands it updates this file deliberately rather than discovering it later.
const gapCollapsed =
  identityOf(PG, query({ "db.query.text": "SELECT * FROM orders" })) ===
  identityOf(PG, query({ "db.query.text": "SELECT * FROM customers" }));
check(
  gapCollapsed,
  "queries against different tables STILL collapse (expected until PRO-77)",
  "if this failed, PRO-77 has landed — flip db.collection.name to required and invert this assertion",
);

console.log("");
if (failures.length) {
  console.error(`FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("identity projection: all checks passed");
