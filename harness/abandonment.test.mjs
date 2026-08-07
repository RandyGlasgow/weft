/**
 * PRO-61 regression test: an interaction abandoned mid-flight still reports
 * every request it started.
 *
 * READ THIS BEFORE CHANGING THE MEASUREMENT METHOD. The obvious way to write
 * this test — listen for the export request with Playwright — does not work and
 * does not fail honestly. Playwright's CDP request events do not report requests
 * issued from a document that is being discarded, so a browser-side listener
 * reports "nothing was sent" for transports that provably did arrive. That false
 * negative cost real time. Teardown behaviour can only be measured at the sink.
 *
 * The sink is the collector's `file` exporter (infra/local-stack/collector.yaml),
 * unbatched, so what lands is what was received, with no indexing delay to
 * mistake for non-determinism.
 *
 * Run against a live stack: `make dev`, then `node harness/abandonment.test.mjs`.
 */
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
// Offset timing only — this file keeps its own reader. See the note at the end
// of harness/README.md for why the split is deliberate.
import { settledOffset } from "./sink.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SINK = resolve(HERE, "../infra/local-stack/sink/spans.jsonl");

const WEB = "http://localhost:5173";
/** Well inside the fan-out: the fast branches take ~56ms, the slow one ~520ms. */
const ABANDON_MS = 200;

const ATTR_ABANDONED = "weft.abandoned";
const ATTR_TRUNCATED = "weft.truncated";
/**
 * The route, not the URL.
 *
 * This used to read `url.full`. Since PRO-64/65 turned contract enforcement on,
 * the raw URL never leaves the browser — `url.full` derives to `http.route` on a
 * fetch span (and to `page.route` on an interaction root, which is why this
 * file, which only looks at fetch spans, needs just the one). The value is
 * already a path with identifiers masked, so there is nothing left to parse out
 * of it with `new URL()`.
 *
 * Note the sink this reads is deliberately NOT redacted by the collector — see
 * the `traces/sink` pipeline in collector.yaml. So what shows up here is what
 * the SDK itself emitted, which is exactly the point: if the browser's
 * redaction regressed, this file would see a raw `url.full` and the assertions
 * below would fail rather than being quietly covered for.
 */
const ATTR_ROUTE = "http.route";
/**
 * What distinguishes a fetch span from an interaction span. The route does not:
 * the `click` spans carry a route too, `page.route`, set from the page's own URL.
 */
const ATTR_METHOD = "http.request.method";
const ATTR_STATUS = "http.response.status_code";

/** The client HTTP spans, excluding the interaction roots. */
const isFetch = (s, a = attrs(s)) => a[ATTR_METHOD] !== undefined;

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

// --- drive ----------------------------------------------------------------

// Record the current size and read only past it afterwards. Do NOT truncate:
// the collector holds this file open, so truncating leaves it writing at its old
// offset and the gap comes back as NUL padding that corrupts line parsing.
const sinkOffset = await readFile(SINK, "utf8")
  .then((s) => s.length)
  .catch(() => {
    throw new Error(`cannot read ${SINK} — is the stack up?`);
  });

const failures = [];
const check = (ok, label, detail = "") =>
  ok ? console.log(`  PASS  ${label}`) : failures.push(`${label}${detail ? " — " + detail : ""}`);

const consoleWarnings = [];

const browser = await chromium.launch();
const page = await browser.newPage();
page.on("console", (m) => m.type() === "warning" && consoleWarnings.push(m.text()));

await page.goto(WEB, { waitUntil: "load" });
await page.click("#load-dashboard");
await page.waitForTimeout(ABANDON_MS);

const inFlightAtAbandon = await page.evaluate(() =>
  Boolean(document.querySelector("#load-dashboard")?.textContent?.includes("Loading")),
);

// Abandon: a real navigation, which is what fires pagehide.
await page.goto("about:blank", { waitUntil: "load" });
await page.waitForTimeout(1500);
await browser.close();

// --- assert: abandonment ---------------------------------------------------

const spans = await readSink(sinkOffset);
const browserSpans = spans.filter((s) => s.service === "web");
const fetchSpans = browserSpans.filter((s) => isFetch(s));
const byPath = (p) => fetchSpans.find((s) => attrs(s)[ATTR_ROUTE] === p);
const paths = fetchSpans.map((s) => attrs(s)[ATTR_ROUTE]);

console.log(`\nabandoned ${ABANDON_MS}ms after click; in flight at abandon: ${inFlightAtAbandon}`);
console.log(`sink: ${spans.length} spans total, ${browserSpans.length} from the browser\n`);

check(inFlightAtAbandon, "fan-out was genuinely in flight when abandoned");

// The defect: before PRO-61 every one of these was missing, because none had
// ended — instrumentation-fetch defers span.end() by a fixed 300ms.
for (const p of ["/api/orders", "/api/customers", "/api/analytics"]) {
  check(paths.includes(p), `browser span present for ${p}`, `saw: ${paths.join(", ") || "none"}`);
}

// The slow branch takes ~520ms, so at 200ms it cannot have responded. It is the
// genuine abandonment: marked as such, and its duration is how long the user
// waited before leaving.
const analytics = byPath("/api/analytics");
check(
  analytics ? attrs(analytics)[ATTR_ABANDONED] === true : false,
  `/api/analytics carries ${ATTR_ABANDONED}`,
  analytics ? `attrs: ${JSON.stringify(attrs(analytics))}` : "span absent",
);
check(
  analytics ? attrs(analytics)[ATTR_STATUS] === undefined : false,
  `/api/analytics really had no response (the mark is justified)`,
);

// The fast branches returned 200 at ~56ms and were only waiting out the 300ms
// observer window. Calling those "abandoned" would report a user abandonment
// that never happened, so they must be marked truncated instead.
for (const p of ["/api/orders", "/api/customers"]) {
  const span = byPath(p);
  check(
    span ? attrs(span)[ATTR_ABANDONED] === undefined : false,
    `${p} is NOT marked abandoned (it completed)`,
    span ? `attrs: ${JSON.stringify(attrs(span))}` : "span absent",
  );
  check(
    span ? attrs(span)[ATTR_TRUNCATED] === true : false,
    `${p} carries ${ATTR_TRUNCATED}`,
  );
}

check(
  consoleWarnings.filter((w) => w.includes("keepalive budget")).length === 0,
  "no keepalive-budget overflow warning",
);

// --- assert: normal completion is untouched --------------------------------
//
// The converse matters as much as the fix. If a teardown after a COMPLETED
// interaction still marked spans, the attributes would appear on ordinary
// traffic and mean nothing — and PRO-63's determinism gate would inherit a
// nondeterministic attribute set. Let the fan-out finish, wait past the 300ms
// observer window so every span has ended on its own, then leave.

// Settled, not bare. The abandoned run above is still landing spans when this
// line is reached — its `/api/analytics` request is still running server-side and
// relay-go batches for 5 s — so a plain byte offset puts the run we just
// abandoned inside the slice we are about to call "clean". Measured on a cold
// stack: 8 browser spans instead of 4, and "completed run still exports all 3
// fetch spans — saw 6". The assertion below then reports the abandonment fix as
// broken using evidence produced by the abandonment fix working.
const offset2 = await settledOffset();
const browser2 = await chromium.launch();
const page2 = await browser2.newPage();
await page2.goto(WEB, { waitUntil: "load" });
await page2.click("#load-dashboard");
await page2.waitForSelector("text=Fan-out completed", { timeout: 15000 });
await page2.waitForTimeout(1200); // clear of the 300ms deferred span end
await page2.goto("about:blank", { waitUntil: "load" });
await page2.waitForTimeout(1500);
await browser2.close();

const clean = (await readSink(offset2)).filter((s) => s.service === "web");
const cleanFetch = clean.filter((s) => isFetch(s));
const marked = clean.filter(
  (s) => attrs(s)[ATTR_ABANDONED] !== undefined || attrs(s)[ATTR_TRUNCATED] !== undefined,
);

console.log(`\ncompleted-interaction run: ${clean.length} browser spans\n`);
check(cleanFetch.length === 3, "completed run still exports all 3 fetch spans", `saw ${cleanFetch.length}`);
check(
  marked.length === 0,
  "no weft.abandoned/weft.truncated on a completed interaction",
  marked.map((s) => JSON.stringify(attrs(s))).join(" | "),
);

console.log("");
if (failures.length) {
  console.error(`FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("abandonment: all checks passed");
