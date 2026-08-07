/**
 * The end-to-end gate for PRO-64 and PRO-65: nothing leaves the system carrying
 * a payload, and each layer of the defence works on its own.
 *
 * Everything else that tests redaction does it against a fake — the Go wrapper
 * against a fake TracerProvider, the browser exporter against plain objects.
 * Those prove the code does what it says. This proves the code is actually
 * WIRED IN, which is a different claim and the one that has been wrong before:
 * PRO-73 shipped a complete, tested transform that redacted nothing, because
 * nothing registered it.
 *
 * Needs a live stack. `make test-e2e`.
 *
 * # The two sinks
 *
 * `spans.jsonl` is deliberately NOT redacted by the collector (see the
 * `traces/sink` pipeline). It records what the SDKs actually emitted, so a
 * regression in source-side redaction shows up here rather than being quietly
 * covered for by the collector. `spans-redacted.jsonl` is the same stream after
 * the collector's generated OTTL. Asserting on both is what makes "defence in
 * depth" a measurement instead of a claim.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { contract as loadContract } from "@weft/contract/fixtures";
import { ruleFor } from "@weft/contract";
// Offset timing only — this file keeps its own reader, like the other two
// pre-PRO-74 end-to-end tests.
import { settledOffset } from "./sink.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SINK = resolve(HERE, "../infra/local-stack/sink/spans.jsonl");
const SINK_REDACTED = resolve(HERE, "../infra/local-stack/sink/spans-redacted.jsonl");
const API = "http://localhost:8080";
const OTLP = "http://localhost:4318/v1/traces";

/**
 * The synthetic record fixtures/relay-go panics while holding. Every one of
 * these must be absent from every sink; they are checked as substrings rather
 * than as attribute values because the entire point is that we do not know which
 * field a payload will arrive in.
 */
const PAYLOAD = ["Testpatient", "000-00-1234", "1970-01-01", "hypertension"];

/**
 * The trace id of the deliberately-unredacted span section 3 injects. Fixed so
 * section 2 can exclude it by identity rather than by pattern — an exemption
 * that matched on content is an exemption a real leak could hide behind.
 */
const INJECTED_TRACE_ID = "11111111111111111111111111111111";

const failures = [];
const check = (ok, label, detail = "") =>
  ok ? console.log(`  PASS  ${label}`) : failures.push(`${label}${detail ? " — " + detail : ""}`);

const c = await loadContract();

const size = async (path) => {
  try {
    return (await readFile(path)).length;
  } catch {
    return 0;
  }
};

async function readSpans(path, fromOffset) {
  let raw;
  try {
    raw = (await readFile(path, "utf8")).slice(fromOffset);
  } catch {
    throw new Error(
      `sink not found at ${path}\n` +
        `Is the stack up? PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH" make dev`,
    );
  }
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let doc;
    try {
      doc = JSON.parse(line);
    } catch {
      continue; // partial trailing write
    }
    for (const rs of doc.resourceSpans ?? []) {
      const resource = Object.fromEntries(
        (rs.resource?.attributes ?? []).map((a) => [a.key, Object.values(a.value ?? {})[0]]),
      );
      for (const ss of rs.scopeSpans ?? []) {
        for (const span of ss.spans ?? []) {
          out.push({ span, resource, scope: ss.scope?.name ?? "" });
        }
      }
    }
  }
  return out;
}

const attrs = (holder) =>
  Object.fromEntries((holder.attributes ?? []).map((a) => [a.key, Object.values(a.value ?? {})[0]]));

/**
 * Poll the sink until `predicate` is satisfied, or give up.
 *
 * Polling rather than sleeping a fixed interval because relay-go exports through
 * a BatchSpanProcessor whose default schedule delay is 5 s — a fixed 3 s wait
 * reports "no spans arrived" and looks exactly like a redaction failure. The
 * browser side flushes on demand and arrives much sooner, so a single constant
 * cannot serve both.
 */
async function waitForSpans(path, fromOffset, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  let spans = [];
  for (;;) {
    spans = await readSpans(path, fromOffset);
    if (predicate(spans) || Date.now() > deadline) return spans;
    await new Promise((r) => setTimeout(r, 500));
  }
}

const payloadIn = (value) => PAYLOAD.filter((p) => JSON.stringify(value).includes(p));

// ---------------------------------------------------------------------------
// 1. The real leak, through the real stack.
// ---------------------------------------------------------------------------

console.log("\n1. the recovered panic that holds a full record\n");

// Settled on the raw sink, then a plain size for the redacted one. The wait is
// what matters and one is enough: both files are written by the same collector
// pipeline, so once the raw sink has been quiet for longer than relay-go's batch
// delay, the redacted sink is quiet too. A bare offset here inherits the
// still-arriving tail of interaction-root.test.mjs, which runs immediately
// before this file, and the audit section below reads EVERY span from this
// offset — so those strays would be audited as if this test had produced them.
const offset = await settledOffset(SINK);
const redactedOffset = await size(SINK_REDACTED);

const response = await fetch(`${API}/api/patient`);
check(response.status === 500, "the handler really did fail", `saw ${response.status}`);
check(
  !payloadIn(await response.text()).length,
  "the client response carries nothing — which is what makes this invisible without tracing",
);

const isPatient = (spans) => spans.some(({ span }) => span.name === "GET /api/patient");
const fresh = await waitForSpans(SINK, offset, isPatient);
check(fresh.length > 0, "spans arrived", `saw ${fresh.length}`);

const patient = fresh.filter(({ span }) => span.name === "GET /api/patient");
check(patient.length > 0, "the failing span arrived");

for (const { span } of patient) {
  const found = payloadIn(span);
  check(found.length === 0, "no payload anywhere on the span", `found ${found.join(", ")}`);

  const events = span.events ?? [];
  const exception = events.find((e) => e.name === "exception");
  check(exception !== undefined, "the exception event survives — you still learn that it threw");

  if (exception) {
    const a = attrs(exception);
    check(a["exception.message"] === undefined, "exception.message is gone");
    check(a["exception.stacktrace"] === undefined, "the raw stacktrace is gone");
    check(a["exception.type"] !== undefined, "exception.type survives");
    check(
      typeof a["weft.exception.frames"] === "string" && a["weft.exception.frames"].includes("boom.go:"),
      "the derived frames survive and still locate the throw site",
      `saw ${a["weft.exception.frames"]}`,
    );
    check(
      !/@v\d|\+0x|goroutine /.test(a["weft.exception.frames"] ?? ""),
      "and carry no versions, argument words or goroutine header",
    );
  }

  // Honest about what this one proves: not much, on THIS span. recoverAndRecord
  // does call SetStatus(codes.Error, err.Error()) with the full record, but
  // otelhttp overwrites the description from the HTTP status after the handler
  // returns — so it passes here even with redaction switched off entirely
  // (verified by unregistering the wrapper and re-running: this check stayed
  // green while five others went red). The real coverage for the status
  // description is TestStatusDescriptionDropped in packages/go, against a fake
  // span with no otelhttp in the way, and the collector half in section 3 below.
  check((span.status ?? {}).message === undefined, "the status description is gone");
  check((span.status ?? {}).code === 2, "but the status CODE survives — it is signal, not payload");
}

// ---------------------------------------------------------------------------
// 2. Default-deny, over everything the run produced.
// ---------------------------------------------------------------------------

console.log("\n2. every attribute on every span is one the contract permits\n");

// Only the spans THIS run produced, not the whole file. The sink is append-only
// and survives across runs, so auditing from offset 0 makes this section fail on
// any leak a previous run deliberately created — which it did, the first time
// redaction was unregistered to check that this file can go red. A test that
// stays red after the defect is fixed is not reporting on the code.
const all = await readSpans(SINK, offset);
const permitted = (key, scope) => {
  const rule = ruleFor(c, "attributes", key, scope);
  return rule !== undefined && rule.disposition === "keep";
};

const offenders = new Map();
for (const { span, scope } of all) {
  // The raw span this file injects below is deliberately unredacted, and the
  // sink pipeline deliberately does not redact. Excluded by trace id rather than
  // by guessing, so a genuine leak cannot hide behind the exemption.
  if (span.traceId === INJECTED_TRACE_ID) continue;
  for (const key of Object.keys(attrs(span))) {
    if (!permitted(key, scope)) offenders.set(key, scope);
  }
  for (const event of span.events ?? []) {
    for (const key of Object.keys(attrs(event))) {
      if (!permitted(key, scope)) offenders.set(key, scope);
    }
  }
}
check(
  offenders.size === 0,
  `${all.length} spans carry only permitted attributes`,
  [...offenders].map(([k, s]) => `${k} (scope ${s})`).join(", "),
);

// ---------------------------------------------------------------------------
// 3. The collector layer, on its own.
// ---------------------------------------------------------------------------

console.log("\n3. the collector redacts a sender that is not running our SDK\n");

const raw = {
  resourceSpans: [
    {
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: "no-weft-sdk" } },
          { key: "host.name", value: { stringValue: "prod-box-17.internal" } },
        ],
      },
      scopeSpans: [
        {
          scope: { name: "third.party/instrumentation" },
          spans: [
            {
              traceId: INJECTED_TRACE_ID,
              spanId: "2222222222222222",
              name: "GET /api/patient",
              kind: 2,
              startTimeUnixNano: "1785704613000000000",
              endTimeUnixNano: "1785704614000000000",
              status: { code: 2, message: `panic: patient Jane Q. Testpatient SSN 000-00-1234` },
              attributes: [
                { key: "http.request.method", value: { stringValue: "GET" } },
                { key: "client.address", value: { stringValue: "203.0.113.9" } },
                { key: "totally.unclassified", value: { stringValue: "Jane Q. Testpatient" } },
              ],
              events: [
                {
                  timeUnixNano: "1785704613500000000",
                  name: "exception",
                  attributes: [
                    { key: "exception.type", value: { stringValue: "*errors.errorString" } },
                    {
                      key: "exception.message",
                      value: { stringValue: "patient Jane Q. Testpatient SSN 000-00-1234 DOB 1970-01-01" },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};

await fetch(OTLP, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(raw),
});
const hasInjected = (spans) => spans.some(({ span }) => span.traceId === INJECTED_TRACE_ID);
const injectedRaw = (await waitForSpans(SINK, offset, hasInjected)).filter(
  ({ span }) => span.traceId === INJECTED_TRACE_ID,
);
const injectedRedacted = (
  await waitForSpans(SINK_REDACTED, redactedOffset, hasInjected)
).filter(({ span }) => span.traceId === INJECTED_TRACE_ID);

// This assertion looks backwards and is not. The unredacted sink MUST still
// contain the payload, because that is what proves this test can see a leak at
// all. If the collector were also filtering this pipeline, section 1 above would
// pass even with source-side redaction completely broken.
check(
  injectedRaw.length === 1 && payloadIn(injectedRaw[0].span).length > 0,
  "the unredacted sink really does show the leak — so this test can detect one",
);

check(injectedRedacted.length === 1, "the injected span reached the redacted sink");
if (injectedRedacted.length === 1) {
  const { span, resource } = injectedRedacted[0];
  const a = attrs(span);
  check(payloadIn(span).length === 0, "the collector removed the payload with no SDK involved");
  check(a["client.address"] === undefined, "client.address dropped at the collector");
  check(a["totally.unclassified"] === undefined, "an unclassified attribute dropped at the collector");
  check(a["http.request.method"] === "GET", "and permitted attributes still pass through");
  check((span.status ?? {}).message === undefined, "status description dropped at the collector");
  check(resource["host.name"] === undefined, "host.name dropped from the resource");
  check(resource["service.name"] === "no-weft-sdk", "service.name survives — it names the sender");
  const exception = (span.events ?? []).find((e) => e.name === "exception");
  check(
    exception !== undefined && attrs(exception)["exception.message"] === undefined,
    "exception.message dropped at the collector",
  );
}

console.log("");
if (failures.length) {
  console.error(`redaction: FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("redaction: all checks passed");
