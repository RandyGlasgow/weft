/**
 * PRO-62 regression test: one physical click produces exactly one interaction
 * root, and its duration is the interaction's.
 *
 * The load-bearing case is `listener-count invariance`. Before this fix the
 * browser emitted one root span per *listener invocation*, so the fixture's
 * three click listeners produced three roots and three trace IDs from one
 * click — and adding a fourth listener anywhere on the page would have made it
 * four. A test that only counts roots on the fixture as it stands today would
 * still pass under a fix that merely hardcoded "take the first root". Adding
 * listeners and asserting the count does not move is what pins the property.
 *
 * Read `abandonment.test.mjs` before changing the measurement method here: it
 * records why teardown must be asserted at the collector sink and never from the
 * browser side. The same applies to everything below.
 *
 * Run against a live stack: `make dev`, then `make test-e2e`.
 */
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
// The one thing this file borrows from the shared reader. Its own reader stays —
// see the note at the bottom of harness/README.md — but the *offset* is a
// different question from how a span is parsed, and getting it wrong is what
// made this file red on a cold stack. See `run()`.
import { settledOffset } from "./sink.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SINK = resolve(HERE, "../infra/local-stack/sink/spans.jsonl");

const WEB = "http://localhost:5173";

const ATTR_INTERACTION = "weft.interaction";
const ATTR_UNSETTLED = "weft.interaction.unsettled";
const ATTR_ABANDONED = "weft.abandoned";
const ATTR_TRUNCATED = "weft.truncated";
const ATTR_METHOD = "http.request.method";
/**
 * The route, not the URL. Since PRO-64/65 turned contract enforcement on, the
 * raw `url.full` never leaves the browser: on a fetch span it derives to
 * `http.route`, and on an interaction root to `page.route` — a click is not an
 * HTTP request, so the root gets a page rather than a route. The values are
 * already masked paths, so there is nothing left to parse with `new URL()`.
 */
const ATTR_ROUTE = "http.route";
const ATTR_PAGE = "page.route";
/**
 * The masked xpath. `target_xpath` is now a derive input and never reaches the
 * wire; `weft.target_xpath` is what the canonicalizer consumes. PRO-65.
 */
const ATTR_XPATH = "weft.target_xpath";

/** Well inside the fan-out: the fast branches take ~30 ms, the slow one ~520 ms. */
const ABANDON_MS = 200;

/**
 * How long after the UI says "done" to wait before abandoning, to land inside
 * the settle window rather than before or after it.
 *
 * The UI reports completion at the last response. `instrumentation-fetch` ends
 * the span 300 ms later, and only then does the root's 500 ms quiet period
 * start — so the interaction is finished-but-still-open from roughly +300 ms to
 * +800 ms. This picks the middle of that.
 */
const SETTLE_WINDOW_MS = 450;

const failures = [];
const check = (ok, label, detail = "") =>
  ok
    ? console.log(`  PASS  ${label}`)
    : (console.log(`  FAIL  ${label}`), failures.push(`${label}${detail ? " — " + detail : ""}`));

/** Attributes arrive as OTLP's tagged-union form; flatten to a plain object. */
function attrs(span) {
  return Object.fromEntries(
    (span.attributes ?? []).map((a) => [a.key, Object.values(a.value ?? {})[0]]),
  );
}

async function readSink(fromOffset) {
  let raw;
  try {
    raw = (await readFile(SINK, "utf8")).slice(fromOffset);
  } catch {
    throw new Error(
      `sink not found at ${SINK}\n` +
        `Is the stack up with the file exporter configured? ` +
        `PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH" make dev`,
    );
  }
  const spans = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let doc;
    try {
      doc = JSON.parse(line);
    } catch {
      continue; // partial trailing write
    }
    for (const rs of doc.resourceSpans ?? []) {
      const service = attrs({ attributes: rs.resource?.attributes })["service.name"];
      for (const ss of rs.scopeSpans ?? [])
        for (const s of ss.spans ?? []) spans.push({ ...s, service });
    }
  }
  return spans;
}

/**
 * Read the sink until it contains what the assertion needs, or time out.
 *
 * Neither a fixed wait nor "wait until the file stops growing" is enough, and
 * both fail dishonestly. `relay-go` uses the Go SDK's default BatchSpanProcessor,
 * whose batch timeout is 5 s, so the backend half of a trace arrives seconds
 * after the browser half and after the sink has already been quiet for a while.
 * Read too early and the backend spans are simply absent — which reads as
 * "context propagation is broken" rather than "I looked too soon". Wait for the
 * spans, not for a clock.
 */
async function readUntil(from, predicate, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  let spans = [];
  do {
    await new Promise((r) => setTimeout(r, 250));
    spans = await readSink(from);
    if (predicate(spans)) return spans;
  } while (Date.now() < deadline);
  return spans;
}

/** Default: the browser has exported the interaction root. */
const hasInteractionRoot = (spans) =>
  spans.some((s) => s.service === "web" && attrs(s)[ATTR_INTERACTION] === true);

const isInteraction = (s) => attrs(s)[ATTR_INTERACTION] === true;
const isFetch = (s) => attrs(s)[ATTR_METHOD] !== undefined;
const nanos = (s) => Number(s.endTimeUnixNano) - Number(s.startTimeUnixNano);
const ms = (s) => nanos(s) / 1e6;
const pathOf = (s) => attrs(s)[ATTR_ROUTE] ?? attrs(s)[ATTR_PAGE];

/**
 * Drive one page session and return the spans it produced.
 *
 * `settle` waits on the SDK's own interaction-settled signal rather than on UI
 * text. That is the whole point of exposing it: the DOM says "done" at the
 * response, ~300 ms before the last span exists, so a flush triggered by the UI
 * is a race — measured in PRO-61 and left for this issue to fix.
 */
async function run(fn, { settle = true, until = hasInteractionRoot } = {}) {
  // Settled, not bare. A plain byte offset only isolates this run from what came
  // BEFORE it in the file; it does nothing about spans still in flight, and
  // `relay-go`'s BatchSpanProcessor keeps writing for ~5 s after a driver has
  // finished. That is not theoretical here — on a COLD stack this file read the
  // trailing interaction of `abandonment.test.mjs`, which runs immediately before
  // it in the suite, and reported "exactly 1 interaction root — saw 2", "3 fetch
  // spans — saw 6" and two browser trace ids. Every one of those failures names
  // the property PRO-62 exists to defend, so the test accused the SDK of the
  // defect it was written to prove absent.
  //
  // It passed on a warm stack and only ever failed cold, which is the condition
  // CI starts in every time — so this was a green suite locally and a red one on
  // the runner, in a file nobody had touched.
  const from = await settledOffset();
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const warnings = [];
  page.on("console", (m) => m.type() === "warning" && warnings.push(m.text()));

  await page.goto(WEB, { waitUntil: "load" });
  await fn(page);

  if (settle) {
    await page.waitForFunction(() => (window.__weftSettled?.() ?? []).length > 0, null, {
      timeout: 20_000,
    });
    await page.evaluate(() => window.__flushTraces());
    await page.waitForTimeout(600);
  }
  await browser.close();
  return { spans: await readUntil(from, until), warnings };
}

const clickDashboard = (page) => page.click("#load-dashboard");

// --- 1. one click, one root ------------------------------------------------

console.log("\n1. one physical click produces one interaction root");

// This one waits for the backend half too, so it can assert that owning the
// interaction root did not cost us cross-service context propagation.
const normal = await run(clickDashboard, {
  until: (spans) => {
    const r = spans.find((s) => s.service === "web" && attrs(s)[ATTR_INTERACTION] === true);
    return Boolean(r) && spans.some((s) => s.service === "relay-go" && s.traceId === r.traceId);
  },
});
const web = normal.spans.filter((s) => s.service === "web");
const roots = web.filter(isInteraction);
const fetches = web.filter(isFetch);

check(roots.length === 1, "exactly 1 interaction root", `saw ${roots.length}`);

const root = roots[0];
check(
  root ? web.every((s) => s.traceId === root.traceId) : false,
  "every browser span from the click is in one trace",
  `saw ${new Set(web.map((s) => s.traceId)).size} browser trace ids`,
);
if (root) {
  const a = attrs(root);
  check(root.name === "click", `root is named "click"`, `saw "${root.name}"`);
  check(a.event_type === "click", "root carries event_type=click");
  check(a.target_element === "BUTTON", "root carries the clicked element", `saw ${a.target_element}`);
  check(
    typeof a[ATTR_XPATH] === "string" && a[ATTR_XPATH].includes("load-dashboard"),
    "root carries the clicked element's masked xpath",
    `saw ${a[ATTR_XPATH]}`,
  );
  check(
    a.target_xpath === undefined,
    "and NOT the raw target_xpath — it is a derive input and must not reach the wire",
    `saw ${a.target_xpath}`,
  );
  check(!root.parentSpanId, "root has no parent");

  // Every fetch nests under it. Before the fix, two of the three roots were
  // empty and only one happened to hold the fan-out.
  check(fetches.length === 3, "3 fetch spans", `saw ${fetches.length}: ${fetches.map(pathOf).join(", ")}`);
  const orphans = fetches.filter((s) => s.parentSpanId !== root.spanId);
  check(orphans.length === 0, "all 3 fetch spans are children of the root", orphans.map(pathOf).join(", "));

  // The root must span the fan-out. It used to be 2.8 ms while its own child
  // was 553 ms — a parent shorter than its child.
  const slowest = Math.max(...fetches.map(ms));
  check(ms(root) >= slowest, "root is at least as long as its slowest child", `root ${ms(root).toFixed(1)}ms vs child ${slowest.toFixed(1)}ms`);

  // And it must not be longer than the work. The root closes on a 500 ms quiet
  // period after a 300 ms observer window, so a root ended at "now" would run
  // ~800 ms past its last child; ending it at its last child's recorded end time
  // is what keeps that instrument out of the measurement — and out of PRO-63's
  // duration comparison.
  const lastChildEnd = Math.max(...fetches.map((s) => Number(s.endTimeUnixNano)));
  const overshootMs = (Number(root.endTimeUnixNano) - lastChildEnd) / 1e6;
  check(
    Math.abs(overshootMs) < 5,
    "root ends with its last child, not when the settle timer fires",
    `overshoot ${overshootMs.toFixed(1)}ms (a timer-derived end would be ~800ms)`,
  );

  // ZoneContextManager is what carries the active span across fetch()'s async
  // boundary, and it is also what made the upstream instrumentation unusable
  // (ADR-0003). Replacing that instrumentation must not have cost us the
  // propagation we kept it for.
  const backend = normal.spans.filter(
    (s) => s.service === "relay-go" && s.traceId === root.traceId,
  );
  check(backend.length > 0, "backend spans joined the interaction's trace");
  const fetchIds = new Set(fetches.map((s) => s.spanId));
  check(
    backend.filter((s) => fetchIds.has(s.parentSpanId)).length === 3,
    "each backend request nests under its browser fetch span",
    `saw ${backend.filter((s) => fetchIds.has(s.parentSpanId)).length}`,
  );
}

check(
  web.every((s) => attrs(s)[ATTR_ABANDONED] === undefined && attrs(s)[ATTR_TRUNCATED] === undefined),
  "a completed interaction carries no teardown markers",
);
check(
  root ? attrs(root)[ATTR_UNSETTLED] === undefined : false,
  "the root settled rather than hitting the duration cap",
);

// --- 2. listener-count invariance ------------------------------------------
//
// The defect measured one root per listener invocation, so the orphan count was
// a property of how many click listeners the page had registered. This is the
// assertion that pins the fix to the right axis.

console.log("\n2. adding click listeners does not add roots");

const extra = await run(async (page) => {
  await page.evaluate(() => {
    const noop = () => {};
    document.addEventListener("click", noop);
    document.addEventListener("click", () => {}, true);
    window.addEventListener("click", () => {});
    document.querySelector("#load-dashboard").addEventListener("click", () => {});
    document.body.addEventListener("click", () => {}, { capture: true });
    // Registered and removed: must leave nothing behind. Our wrapper replaces
    // the listener the caller passed, so removeEventListener has to resolve the
    // original back to it or the listener can never be detached.
    const removable = () => {};
    document.addEventListener("click", removable);
    document.removeEventListener("click", removable);
  });
  await clickDashboard(page);
});

const extraRoots = extra.spans.filter((s) => s.service === "web").filter(isInteraction);
check(
  extraRoots.length === 1,
  "still exactly 1 root with 5 extra click listeners registered",
  `saw ${extraRoots.length} (one per listener would be 8)`,
);
check(
  extra.spans.filter((s) => s.service === "web").filter(isFetch).length === 3,
  "the fan-out is still captured",
);

// --- 3. a click that starts nothing ----------------------------------------
//
// Deliberately still a root: a click that did nothing is a real user action, and
// making root count depend on what the handler did would put the UI's behaviour
// back into the tree shape. With no children its end time is its start time.

console.log("\n3. a click that starts no request is a zero-duration root");

const idle = await run((page) => page.click("h1"));
const idleRoots = idle.spans.filter((s) => s.service === "web").filter(isInteraction);
check(idleRoots.length === 1, "exactly 1 root for a click on a non-interactive element", `saw ${idleRoots.length}`);
check(
  idleRoots[0] ? attrs(idleRoots[0]).target_element === "H1" : false,
  "the root names the element actually clicked, not the listener's element",
  idleRoots[0] ? `saw ${attrs(idleRoots[0]).target_element}` : "no root",
);
check(
  idleRoots[0] ? nanos(idleRoots[0]) === 0 : false,
  "a childless root has zero duration, not a settle-timer duration",
  idleRoots[0] ? `${ms(idleRoots[0]).toFixed(1)}ms` : "no root",
);

// --- 4. abandoned mid-flight -----------------------------------------------
//
// The interaction root is now one of the spans open at teardown, so it goes
// through PRO-61's force-end path. It must arrive, and it must be marked.

console.log("\n4. an interaction abandoned mid-flight still arrives, marked");

const abandoned = await run(
  async (page) => {
    await clickDashboard(page);
    await page.waitForTimeout(ABANDON_MS);
    await page.goto("about:blank", { waitUntil: "load" });
    await page.waitForTimeout(1500);
  },
  { settle: false },
);

const abandonedWeb = abandoned.spans.filter((s) => s.service === "web");
const abandonedRoots = abandonedWeb.filter(isInteraction);
check(abandonedRoots.length === 1, "the interaction root survives teardown", `saw ${abandonedRoots.length}`);
check(
  abandonedRoots[0] ? attrs(abandonedRoots[0])[ATTR_ABANDONED] === true : false,
  `an interaction the user walked out on carries ${ATTR_ABANDONED}`,
);
// PRO-61's split still holds underneath: the slow branch had no response and is
// a genuine abandonment; the fast ones had returned and are merely truncated.
const analytics = abandonedWeb.filter(isFetch).find((s) => pathOf(s) === "/api/analytics");
check(
  analytics ? attrs(analytics)[ATTR_ABANDONED] === true : false,
  "/api/analytics is still marked abandoned (PRO-61 intact)",
);
for (const p of ["/api/orders", "/api/customers"]) {
  const span = abandonedWeb.filter(isFetch).find((s) => pathOf(s) === p);
  check(
    span ? attrs(span)[ATTR_TRUNCATED] === true : false,
    `${p} is still marked truncated, not abandoned (PRO-61 intact)`,
  );
}

// --- 5. finished, but abandoned inside the settle window -------------------
//
// The regression this pairs with: an interaction that COMPLETED and was merely
// waiting out its quiet period is still open at teardown. If the force-end path
// caught it, every user who navigated away shortly after a successful click
// would report an abandonment that never happened — the same false positive
// PRO-61's two-marker split exists to prevent, reintroduced one level up.

console.log("\n5. a finished interaction abandoned inside its settle window is not an abandonment");

const inWindow = await run(
  async (page) => {
    await clickDashboard(page);
    await page.waitForSelector("text=Fan-out completed", { timeout: 15_000 });
    await page.waitForTimeout(SETTLE_WINDOW_MS);
    const stillOpen = await page.evaluate(() => (window.__weftSettled?.() ?? []).length === 0);
    check(stillOpen, "the interaction really was still open when the page went away");
    await page.goto("about:blank", { waitUntil: "load" });
    await page.waitForTimeout(1500);
  },
  { settle: false },
);

const windowWeb = inWindow.spans.filter((s) => s.service === "web");
const windowRoots = windowWeb.filter(isInteraction);
check(windowRoots.length === 1, "the root arrives", `saw ${windowRoots.length}`);
check(
  windowRoots[0] ? attrs(windowRoots[0])[ATTR_ABANDONED] === undefined : false,
  `a completed interaction is NOT marked ${ATTR_ABANDONED}`,
  windowRoots[0] ? JSON.stringify(attrs(windowRoots[0])) : "no root",
);
check(
  windowWeb.filter(isFetch).length === 3,
  "all 3 fetch spans still arrive",
  `saw ${windowWeb.filter(isFetch).length}`,
);
if (windowRoots[0] && windowWeb.filter(isFetch).length === 3) {
  const slowest = Math.max(...windowWeb.filter(isFetch).map(ms));
  check(
    ms(windowRoots[0]) >= slowest,
    "and its duration is still the interaction's, not the moment of teardown",
    `root ${ms(windowRoots[0]).toFixed(1)}ms vs slowest child ${slowest.toFixed(1)}ms`,
  );
}

// --- 6. same click, same browser-side shape --------------------------------
//
// Not PRO-63's gate — that one compares 100 canonicalized trees and belongs with
// the canonicalizer. This asserts only the property this issue is responsible
// for: repeating the interaction does not change the shape of the BROWSER tree.
//
// Deliberately browser-only, and the reason is a finding rather than a
// convenience. The backend subtree is NOT stable run to run: `relay-go` emits a
// `prepare SELECT` span only the first time a statement is prepared on a pooled
// connection, so an otherwise identical interaction produces 8 or 9 of them
// depending on which connection it drew and what ran before it. Real
// non-determinism, in the server, from connection-pool state — outside this
// issue, and something PRO-63's "100 identical trees" cannot assert on raw
// spans. It is what PRO-74's canonicalizer has to absorb.

console.log("\n6. repeated interactions produce the same browser-side shape");

const shapes = [];
for (let i = 0; i < 3; i++) {
  const { spans } = await run(clickDashboard);
  const local = spans.filter((s) => s.service === "web");
  const localRoot = local.find(isInteraction);
  shapes.push(
    JSON.stringify({
      roots: local.filter(isInteraction).length,
      traces: new Set(local.map((s) => s.traceId)).size,
      names: local.map((s) => s.name).sort(),
      childrenOfRoot: localRoot
        ? local.filter((s) => s.parentSpanId === localRoot.spanId).map((s) => s.name).sort()
        : null,
      markers: [
        ...new Set(local.flatMap((s) => Object.keys(attrs(s)).filter((k) => k.startsWith("weft.")))),
      ].sort(),
    }),
  );
}
check(
  new Set(shapes).size === 1,
  "3 identical interactions produce 3 identical browser-side shapes",
  [...new Set(shapes)].join("\n      vs\n      "),
);

console.log("");
if (failures.length) {
  console.error(`FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("interaction-root: all checks passed");
