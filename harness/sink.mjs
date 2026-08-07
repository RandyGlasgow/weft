/**
 * Reading the collector's span sink (PRO-74).
 *
 * Assertions read raw spans from the collector's `file` exporter, never Jaeger.
 * Jaeger is a search index with an ingest delay, and asserting against it injects
 * false non-determinism into the instrument that exists to measure
 * non-determinism. The sink pipeline in `infra/local-stack/collector.yaml` is
 * unbatched for the same reason.
 *
 * `abandonment.test.mjs`, `interaction-root.test.mjs` and `redaction.test.mjs`
 * each carry their own copy of a reader like this one. They are deliberately
 * left alone here: folding three working end-to-end tests into a new module is a
 * change to their evidence, and this issue is not the place to make it. This is
 * the shared version going forward, and it differs from theirs in one way that
 * matters — it carries each span's **resource** attributes, which the
 * canonicalizer needs because `service.name` is identity-bearing.
 */
import { readFile } from "node:fs/promises";

export const SINK = new URL("../infra/local-stack/sink/spans.jsonl", import.meta.url);

/**
 * The same spans AFTER clock-skew correction (PRO-66).
 *
 * A third file rather than a processor on `SINK`, for the reason `SINK` has no
 * processors at all: that file is a record of what the SDKs emitted, and a
 * correction applied there would hide an SDK timestamp regression behind the
 * collector. Reading both is what shows the correction working — the same span
 * appears in each, and only its timestamps differ.
 *
 * Structure, identity and warm-up are asserted against `SINK`. Only the
 * cross-process timing invariants read this one, because only they are the
 * question skew makes unanswerable.
 */
export const SINK_CORRECTED = new URL(
  "../infra/local-stack/sink/spans-corrected.jsonl",
  import.meta.url,
);

const flatten = (attributes) =>
  Object.fromEntries((attributes ?? []).map((a) => [a.key, Object.values(a.value ?? {})[0]]));

/** Current size of a sink, for slicing a run's spans out of an append-only file. */
export const offset = (sink = SINK) =>
  readFile(sink, "utf8").then((s) => s.length).catch(() => 0);

/**
 * Wait for the sink to stop growing, then return its size.
 *
 * A byte offset only isolates a run from what came BEFORE it. It does nothing
 * about the previous test's spans still in flight, and they arrive late by
 * design: `relay-go` uses the Go SDK's default `BatchSpanProcessor`, whose
 * schedule delay is 5 s, so a test that has finished driving is still producing
 * sink writes seconds later.
 *
 * This is not hypothetical. Adding `skew.test.mjs` to the suite immediately
 * before `determinism.test.mjs` made the latter count 109 interactions where it
 * had driven 100, and report three distinct canonical forests — the two extra
 * "forests" being half-arrived traces from the test before it. The failure
 * looked exactly like SDK non-determinism, which is the one thing that gate
 * exists to detect and the one thing it was not seeing.
 *
 * `quietMs` must exceed that 5 s batch delay or this returns during a lull
 * rather than at the end.
 */
export async function settledOffset(sink = SINK, quietMs = 6000, pollMs = 250) {
  let last = await offset(sink);
  let quietSince = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, pollMs));
    const now = await offset(sink);
    if (now !== last) {
      last = now;
      quietSince = Date.now();
    } else if (Date.now() - quietSince >= quietMs) {
      return now;
    }
  }
}

/**
 * Every span written after `fromOffset`, in the canonicalizer's shape.
 *
 * The sink is append-only across runs, so every read is scoped to a byte offset
 * taken before the interaction. Reading the whole file mixes in earlier runs —
 * including other test files' — and any "every span" assertion built on that is
 * measuring the wrong population.
 */
export async function readSpans(fromOffset = 0, sink = SINK) {
  let raw;
  try {
    raw = (await readFile(sink, "utf8")).slice(fromOffset);
  } catch {
    throw new Error(
      `sink not found at ${sink.pathname}\n` +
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
      const resource = flatten(rs.resource?.attributes);
      for (const ss of rs.scopeSpans ?? [])
        for (const s of ss.spans ?? [])
          spans.push({
            spanId: s.spanId,
            parentSpanId: s.parentSpanId || null,
            traceId: s.traceId,
            name: s.name,
            kind: s.kind ?? null,
            scope: ss.scope?.name,
            resource,
            attributes: flatten(s.attributes),
            startTimeUnixNano: s.startTimeUnixNano,
            endTimeUnixNano: s.endTimeUnixNano,
          });
    }
  }
  return spans;
}

/**
 * Poll the sink until `predicate` is satisfied, or time out and return what
 * arrived.
 *
 * Wait for spans, not for a clock. `relay-go` uses the Go SDK's default
 * `BatchSpanProcessor`, whose schedule delay is 5 s, so the backend half of a
 * trace lands seconds after the browser half — long after the sink has gone
 * quiet. A fixed wait reads as "context propagation is broken"; the next read
 * then picks the stragglers up and reads as "two traces". Neither failure looks
 * like the timing bug it is.
 */
export async function readUntil(fromOffset, predicate, timeoutMs = 30_000, sink = SINK) {
  const deadline = Date.now() + timeoutMs;
  let spans = [];
  do {
    await new Promise((r) => setTimeout(r, 250));
    spans = await readSpans(fromOffset, sink);
    if (predicate(spans)) return spans;
  } while (Date.now() < deadline);
  return spans;
}
