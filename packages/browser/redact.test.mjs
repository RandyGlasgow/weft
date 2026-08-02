/**
 * The redacting exporter's own assertions.
 *
 * `RedactingSpanExporter` touches nothing but plain objects — `ReadableSpan` is
 * a structural interface, which is the entire reason this seam was chosen — so
 * this runs under plain node with no DOM and no stack, and belongs in
 * `make test` rather than `make test-e2e`.
 *
 * The spans below are shaped like the ones the fixture stack actually emits.
 * The exception case is the browser mirror of `packages/go/redact_test.go`:
 * the same assertion against a different SDK and a different seam, which is the
 * only way to know the two runtimes agree about what leaves the process.
 */
import { RedactingSpanExporter } from "./src/redact.ts";
import { contract } from "@weft/contract/fixtures";

const c = await contract();

const failures = [];
const check = (ok, label, detail = "") =>
  ok ? console.log(`  PASS  ${label}`) : failures.push(`${label}${detail ? " — " + detail : ""}`);

/** Runs one span through the exporter and returns what the inner exporter saw. */
const exportOne = (span, onDrift) => {
  let captured;
  const inner = {
    export: (spans, cb) => {
      captured = spans;
      cb({ code: 0 });
    },
    shutdown: () => Promise.resolve(),
  };
  let result;
  new RedactingSpanExporter(inner, c, onDrift ?? (() => {})).export([span], (r) => {
    result = r;
  });
  return { spans: captured, result };
};

const span = (overrides) => ({
  name: "span",
  kind: 0,
  spanContext: () => ({ traceId: "t", spanId: "s", traceFlags: 1 }),
  parentSpanContext: undefined,
  startTime: [1, 0],
  endTime: [2, 0],
  status: { code: 0 },
  attributes: {},
  links: [],
  events: [],
  duration: [1, 0],
  ended: true,
  resource: { attributes: { "service.name": "web" } },
  instrumentationScope: { name: "@opentelemetry/instrumentation-fetch" },
  droppedAttributesCount: 0,
  droppedEventsCount: 0,
  droppedLinksCount: 0,
  ...overrides,
});

const PHI = "failed to render report for patient {Name:Jane Q. Testpatient SSN:000-00-1234}";

console.log("\nthe exception surface — the leak PRO-64 exists for\n");

{
  const { spans } = exportOne(
    span({
      events: [
        {
          time: [1, 5],
          name: "exception",
          attributes: {
            "exception.type": "TypeError",
            "exception.message": PHI,
            "exception.stacktrace": `TypeError: ${PHI}\n    at render (http://localhost:5173/src/report.ts:42:11)`,
          },
        },
      ],
    }),
  );
  const event = spans[0].events[0];

  check(event !== undefined && event.name === "exception", "the exception event itself survives");
  check(
    event.attributes["exception.message"] === undefined,
    "exception.message never reaches the exporter",
  );
  check(event.attributes["exception.type"] === "TypeError", "exception.type survives");
  check(
    event.attributes["weft.exception.frames"] === "render report.ts:42:11",
    "frames are kept, bounded to name and basename:line",
    `got ${JSON.stringify(event.attributes["weft.exception.frames"])}`,
  );
  check(
    !JSON.stringify(event.attributes).includes("000-00-1234"),
    "nothing on the event carries the payload",
  );
}

{
  // The trap: the stack's own first line is the message. If the frame parser
  // rescued it, the payload would come back through the attribute meant to be
  // the safe half.
  const { spans } = exportOne(
    span({
      events: [
        {
          time: [1, 5],
          name: "exception",
          attributes: { "exception.type": "Error", "exception.stacktrace": PHI },
        },
      ],
    }),
  );
  const attrs = spans[0].events[0].attributes;
  check(
    attrs["weft.exception.frames"] === undefined,
    "a stacktrace that is not a stack trace is declined, not passed through",
  );
  check(!JSON.stringify(attrs).includes("000-00-1234"), "the declined value did not leak");
}

console.log("\nstatus description\n");

{
  const { spans } = exportOne(span({ status: { code: 2, message: PHI } }));
  check(spans[0].status.code === 2, "the status code survives — it is signal, not payload");
  check(spans[0].status.message === undefined, "the status description is dropped");
}

console.log("\ndefault-deny on span attributes\n");

{
  const drift = [];
  const { spans } = exportOne(
    span({
      attributes: {
        "http.request.method": "GET",
        "url.full": "http://localhost:8080/api/orders/42?token=hunter2",
        "user_agent.original": "Mozilla/5.0",
        "some.new.attribute": "from an instrumentation upgrade",
      },
    }),
    (d) => drift.push(d),
  );
  const attrs = spans[0].attributes;

  check(attrs["user_agent.original"] === undefined, "user_agent.original is dropped");
  check(attrs["url.full"] === undefined, "the raw url never reaches the wire");
  check(
    attrs["http.route"] === "/api/orders/{id}",
    "the route is derived and the record id masked",
    `got ${JSON.stringify(attrs["http.route"])}`,
  );
  check(attrs["some.new.attribute"] === undefined, "an unclassified attribute is dropped");
  check(
    drift.some((d) => d.kind === "unknown" && d.key === "some.new.attribute"),
    "and the drop is reported rather than silent",
  );
}

console.log("\nthe original span is not mutated\n");

{
  // The property that makes an exporter wrapper the right seam rather than a
  // mutating SpanProcessor. The two processors ahead of this one in the pipeline
  // read spans to decide when an interaction has settled; if redaction mutated
  // them, what they observe would depend on registration order.
  const original = span({
    attributes: { "user_agent.original": "Mozilla/5.0", "http.request.method": "GET" },
    status: { code: 2, message: PHI },
  });
  exportOne(original);
  check(
    original.attributes["user_agent.original"] === "Mozilla/5.0",
    "span attributes are untouched on the original",
  );
  check(original.status.message === PHI, "the original status description is untouched");
}

console.log("\nthe scope override still applies through the exporter\n");

{
  const { spans } = exportOne(
    span({
      instrumentationScope: { name: "@weft/browser" },
      attributes: {
        "weft.interaction": true,
        event_type: "click",
        target_element: "BUTTON",
        target_xpath: '//*[@id="load"]',
        "url.full": "http://localhost:5173/orders",
      },
    }),
  );
  const attrs = spans[0].attributes;
  check(attrs["page.route"] === "/orders", "an interaction root derives page.route");
  check(
    attrs["http.route"] === undefined,
    "and NOT http.route — a click is not an HTTP request",
  );
}

console.log("");
if (failures.length) {
  console.error(`redacting exporter: FAILED (${failures.length}):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("redacting exporter: all checks passed");
