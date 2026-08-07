/**
 * Interaction-scoped tracing.
 *
 * OpenTelemetry gives you a span per fetch. This gives you a span per
 * interaction: one root opened on user input, held through the resulting
 * request fan-out, closed when the UI settles.
 *
 * "When the UI settles" has no clean answer. The one we picked is subtree
 * quiescence — the root closes once no span in its trace has been open for a
 * quiet period — and its end time is its last child's end time, not the moment
 * the timer fired. See interaction.ts, which also explains why the interaction
 * root is ours rather than `@opentelemetry/instrumentation-user-interaction`'s.
 *
 * Version-sensitive: pinned to the OTel JS 2.x line. In 2.x the SDK dropped
 * `provider.addSpanProcessor(...)` — span processors are passed to the
 * WebTracerProvider constructor via `spanProcessors` — and the `Resource`
 * class was removed in favour of `resourceFromAttributes`.
 */
import { WebTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-web";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { ZoneContextManager } from "@opentelemetry/context-zone";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { W3CTraceContextPropagator, hrTime } from "@opentelemetry/core";
import { registerInstrumentations } from "@opentelemetry/instrumentation";
import { FetchInstrumentation } from "@opentelemetry/instrumentation-fetch";
import { InFlightSpanTracker, registerTeardownHandlers } from "./teardown";
import { InteractionTracker, instrumentUserInteractions } from "./interaction";
import { RedactingSpanExporter, type DriftListener } from "./redact";
import contractJson from "@weft/contract/contract.json" with { type: "json" };
import { validate, type Contract } from "@weft/contract";
import type {
  InteractionEnd,
  InteractionEndListener,
  InteractionOptions,
} from "./interaction";

import { ATTR_ABANDONED, ATTR_TRUNCATED } from "./teardown";
import {
  ATTR_INTERACTION,
  ATTR_UNSETTLED,
  ATTR_EVENT_TYPE,
  ATTR_TARGET_ELEMENT,
  ATTR_TARGET_XPATH,
  ATTR_URL_FULL,
} from "./interaction";

export { ATTR_ABANDONED, ATTR_TRUNCATED } from "./teardown";
export {
  ATTR_INTERACTION,
  ATTR_UNSETTLED,
  ATTR_EVENT_TYPE,
  ATTR_TARGET_ELEMENT,
  ATTR_TARGET_XPATH,
  ATTR_URL_FULL,
} from "./interaction";
export type { InteractionEnd, InteractionEndListener, InteractionOptions };

/**
 * Exported so a consumer with its own exporter or its own pipeline can still get
 * the contract applied. `initTracing` wires it for you; this is for anyone who
 * is not using `initTracing`.
 */
export { RedactingSpanExporter, defaultDriftListener } from "./redact";
export type { DriftListener } from "./redact";

/**
 * Every attribute this package writes.
 *
 * Assembled from the constants themselves rather than restated, and living here
 * rather than in either module, because it is the whole package's surface.
 *
 * `contract.test.mjs` fails if anything in this list is unclassified in
 * `@weft/contract`. Without that check, adding an attribute to the SDK and
 * forgetting the contract means it is silently dropped the moment PRO-65 turns
 * default-deny on — and the symptom would look like an instrumentation bug
 * rather than a missing line of JSON.
 *
 * Exported rather than test-only: a consumer assembling its own allowlist wants
 * exactly this list.
 */
export const EMITTED_ATTRIBUTES: readonly string[] = [
  ATTR_INTERACTION,
  ATTR_UNSETTLED,
  ATTR_EVENT_TYPE,
  ATTR_TARGET_ELEMENT,
  ATTR_TARGET_XPATH,
  ATTR_URL_FULL,
  ATTR_ABANDONED,
  ATTR_TRUNCATED,
];

export interface TracingOptions {
  /**
   * `service.name` on every span this SDK emits. Part of the canonical
   * identity a trace is compared on, so it names the deployed service rather
   * than describing it.
   */
  serviceName: string;

  /**
   * OTLP/HTTP traces endpoint, e.g. `https://collector.example.com/v1/traces`.
   * Required, and deliberately without a localhost default: a shipped SDK that
   * silently points at the developer's machine fails quietly in production.
   */
  otlpUrl: string;

  /**
   * Origins that should receive a `traceparent` header on cross-origin fetch.
   *
   * CRITICAL for any app whose API is on a different origin: without a match
   * here the browser will NOT inject `traceparent`, and the frontend and
   * backend show up as two separate, individually valid-looking traces. That
   * is much harder to notice than an outright error. Omit only when every
   * instrumented request is same-origin.
   */
  propagateTraceHeaderCorsUrls?: (string | RegExp)[];

  /**
   * Which DOM events open an interaction root, and how patiently one is held
   * open. Defaults are `["click"]`, a 500 ms quiet period, and a 30 s ceiling.
   */
  interaction?: InteractionOptions;

  /**
   * Called when the span contract drops or rewrites something.
   *
   * Redaction is on by default and cannot be turned off from here — a privacy
   * default with an off switch in the constructor is not a default. What this
   * gives you is visibility: an unclassified attribute is dropped, and this is
   * how you find out rather than discovering it as missing data later. Defaults
   * to reporting each distinct drift once through OTel's `diag`.
   */
  onContractDrift?: DriftListener;
}

export interface TracingHandle {
  /**
   * Export everything currently buffered. Resolves once the batch processor
   * has handed it to the exporter.
   */
  forceFlush(): Promise<void>;

  /**
   * Observe interactions as they close — the SDK's answer to "has the UI
   * settled", which nothing outside it can otherwise know. Returns an
   * unsubscribe.
   *
   * A capability rather than a test hook (ADR-0001): flushing before a
   * deliberate teardown and reporting interaction latency are both things a
   * real consumer does. The test bench is one such consumer.
   */
  onInteractionEnd(listener: InteractionEndListener): () => void;
}

/**
 * This client's clock, right now, as unix nanoseconds — read from the same
 * source the SDK times spans with (PRO-66).
 *
 * `hrTime()` is `performance.timeOrigin + performance.now()`, which is exactly
 * how OTel derives a span's start. Reading the same source is the point: the
 * offset the collector computes is only meaningful if the send-time and the
 * span timestamps it corrects are in one frame. `Date.now()` is a second,
 * separate clock in the browser and can disagree with this one by milliseconds.
 *
 * Formatted from the `[seconds, nanoseconds]` pair rather than via
 * `hrTimeToNanoseconds`, which returns a `number`: unix nanoseconds are ~1.8e18,
 * past the 2^53 where a double stops being exact, and silently rounding the
 * quantity a correction is computed from is not a good trade for one less line.
 */
function sentAtUnixNano(): string {
  const [seconds, nanos] = hrTime();
  return `${seconds}${String(nanos).padStart(9, "0")}`;
}

/**
 * Watches how long this client's exports to the collector take on the wire, so
 * the next one can report it (PRO-66).
 *
 * The collector subtracts half of that from the offset it computes. Without it,
 * `receipt - sent` charges the whole one-way export latency to the clock and
 * every corrected span lands late by it — measured here, a 7.8-11.9 ms round
 * trip against a true parent-to-child gap of the same order, which is enough to
 * put a parent after the child it caused.
 *
 * Two wrong ways to measure this were tried first, and both are worth naming
 * because each looks correct:
 *
 * - **Reading `performance.getEntriesByType("resource")`** returns nothing.
 *   `@opentelemetry/instrumentation-fetch` calls `clearResourceTimings()` once
 *   it has correlated a request, so on a page running this SDK the buffer is
 *   permanently empty. Measured: 0 entries of any kind.
 * - **Timing the exporter's own `export()` callback** overshoots badly. It
 *   includes promise scheduling, the retry wrapper and the concurrency limiter,
 *   none of which are on the wire. Measured: it reported roughly twice the real
 *   round trip, and the collector then over-corrected by ~16 ms — turning an
 *   under-correction into an over-correction rather than fixing anything.
 *
 * A `PerformanceObserver` is delivered entries as they are created, so it sees
 * them before the instrumentation clears the buffer — verified against a live
 * page where the buffer held 1 entry and the observer had seen every export.
 * `duration` is `responseEnd - startTime`, which puts client-side queueing on
 * the uphill leg where the send-time stamp already sits, and is readable
 * cross-origin without `Timing-Allow-Origin`.
 *
 * Necessarily the PREVIOUS export's round trip: the current one has not
 * finished. The first export therefore reports nothing and is corrected by
 * `receipt - sent` alone, biased by one transit — see ADR-0008.
 */
class ExportRoundTrip {
  /** Nanoseconds, or undefined until one export has completed. */
  lastNanos: number | undefined;

  constructor(otlpUrl: string) {
    if (typeof PerformanceObserver !== "function") return;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        // A zero duration is a timing the browser withheld rather than a round
        // trip that took no time.
        if (entry.name !== otlpUrl || entry.duration <= 0) continue;
        this.lastNanos = Math.round(entry.duration * 1e6);
      }
    }).observe({ type: "resource", buffered: true });
  }
}

/**
 * Install the browser tracing pipeline.
 *
 * MUST be called before anything issues a request — the FetchInstrumentation
 * patches `window.fetch` here, and requests made before that call escape
 * instrumentation entirely. The same now goes for listeners: this patches
 * `EventTarget.prototype.addEventListener`, and a click listener registered
 * before this call is not wrapped, so requests it issues become parentless
 * roots rather than children of the interaction.
 */
export function initTracing(options: TracingOptions): TracingHandle {
  // Tracks started-but-unended spans so teardown can close them rather than
  // lose them. Registered BEFORE the batch processor so that when it ends a
  // span at teardown, the batch processor's onEnd still runs and the span
  // reaches the buffer in time for the same flush.
  const inFlight = new InFlightSpanTracker();

  // Holds each interaction root open until its subtree goes quiet. Also a span
  // processor, because "is this interaction finished" is answerable from nothing
  // but the starts and ends of the spans in its trace.
  const interactions = new InteractionTracker(options.interaction);

  // The span contract, enforced on the way out. Validated rather than trusted:
  // a contract violating its own invariants redacts in ways that look like
  // instrumentation bugs, and `identity implies not dropped` fails silently.
  const contract = contractJson as Contract;
  const contractErrors = validate(contract);
  if (contractErrors.length > 0) {
    throw new Error(`@weft/contract is invalid: ${contractErrors.join("; ")}`);
  }

  // Watches export round trips so each export can tell the collector what the
  // last one cost. See ExportRoundTrip.
  const roundTrip = new ExportRoundTrip(options.otlpUrl);

  const exporter = new OTLPTraceExporter({
    url: options.otlpUrl,
    // The send-time stamp that makes clock-skew correction possible (PRO-66).
    // The browser clock belongs to the end user's device and is routinely
    // wrong; the collector's is not. Pairing this with the collector's receipt
    // time gives an offset per batch, which is what it corrects by.
    //
    // A function, not an object: `headers` is awaited inside the transport's
    // `send()`, so this runs once per export and stamps the moment the batch
    // actually leaves. A static value would be the moment `initTracing` ran and
    // would drift further out with every subsequent batch — which is the
    // failure the per-batch rule exists to avoid.
    headers: async () => {
      const headers: Record<string, string> = { "x-weft-sent-at": sentAtUnixNano() };
      // Omitted rather than sent as 0 before the first export completes. A
      // missing header leaves the collector on `receipt - sent`, which is
      // merely biased; a zero would assert a round trip of nothing, which is a
      // measurement claim that is false.
      if (roundTrip.lastNanos !== undefined) {
        headers["x-weft-rtt-ns"] = String(roundTrip.lastNanos);
      }
      return headers;
    },
  });

  const provider = new WebTracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: options.serviceName,
    }),
    spanProcessors: [
      inFlight,
      interactions,
      // Redaction wraps the EXPORTER, not a processor in this list. The two
      // processors above read spans to decide when an interaction has settled;
      // they must see the real span. Only what leaves the page is redacted, and
      // it is the last thing to touch a span. See redact.ts.
      // The scheduled delay is a BACKSTOP, not the export cadence. Exports are
      // driven by interactions settling (registered below); this timer only
      // catches spans that never belonged to one.
      //
      // Raised from the 5 s default because a periodic timer that fires
      // mid-interaction splits the trace across two batches, and clock-skew
      // correction is per batch — so a split trace gets two different offsets
      // and its own spans stop being comparable to each other (ADR-0008). The
      // odds of the timer landing inside an interaction are roughly its
      // duration over this period: ~32% at 5 s against a 1.6 s interaction,
      // ~5% at 30 s. It cannot be driven to zero by making the number bigger,
      // which is why the flush below exists and this is only a floor under it.
      //
      // 30 s matches the interaction duration cap, so nothing that is going to
      // settle is left buffered longer than an interaction could legally last.
      new BatchSpanProcessor(
        new RedactingSpanExporter(exporter, contract, options.onContractDrift),
        { scheduledDelayMillis: 30_000 },
      ),
    ],
  });

  // ZoneContextManager (CRITICAL): keeps the active span attached across the
  // async boundary of fetch(), so the fetch spans nest under the interaction
  // root instead of becoming disconnected roots. It is also what made the
  // upstream user-interaction instrumentation unusable — see ADR-0003.
  // W3CTraceContextPropagator (CRITICAL): emits/reads the `traceparent` header
  // so the browser trace joins the backend trace. This is the SDK default, but
  // we register it explicitly to be unambiguous per the shared contract.
  provider.register({
    contextManager: new ZoneContextManager(),
    propagator: new W3CTraceContextPropagator(),
  });

  // Export one interaction at a time (PRO-66, ADR-0008).
  //
  // The export unit is now the same as the unit of meaning. That is worth it on
  // its own — a timer that cuts an interaction in half puts a partial trace on
  // the wire for no reason — but the reason it landed here is clock skew. The
  // collector computes one correction per batch, so two halves of one
  // interaction arriving in different batches are corrected by different
  // amounts, and spans from a single process stop being mutually comparable.
  // Uncorrected data never had that problem: one wrong clock is at least a
  // consistent one.
  //
  // Safe to flush from this callback because `finish()` ends the root BEFORE
  // notifying listeners, and `end()` runs the whole span-processor chain
  // synchronously — so the batch processor has already buffered the root by the
  // time this runs. Flushing any earlier would export the children and leave
  // the root for the next batch, which is the exact split this removes.
  //
  // Not awaited, and failures are the exporter's to report: an interaction
  // ending is not a place to block, and this is a flush of a queue that will be
  // retried anyway.
  interactions.onInteractionEnd(() => {
    void provider.forceFlush().catch(() => {});
  });

  registerInstrumentations({
    instrumentations: [
      new FetchInstrumentation({
        propagateTraceHeaderCorsUrls: options.propagateTraceHeaderCorsUrls,
        // Clears the PerformanceResourceTiming entries after each request so
        // the resource buffer does not fill up during repeated fan-outs.
        clearTimingResources: true,
      }),
    ],
  });

  // --- Interaction roots ---------------------------------------------------
  // Registered AFTER the provider so the tracer is the real one, and BEFORE the
  // application mounts so every listener it adds is wrapped. A listener
  // registered ahead of this is not wrapped, and requests it issues become
  // parentless roots — the same ordering requirement fetch instrumentation has.
  instrumentUserInteractions(
    provider.getTracer("@weft/browser"),
    interactions,
    options.interaction,
  );

  // --- Teardown -----------------------------------------------------------
  // Product, not a test affordance: this fires on the real teardown of a real
  // user's page. The fixture-only forced flush is a different thing and lives
  // in the fixture.
  //
  // See teardown.ts for why flushing alone was never enough: the spans that go
  // missing are the ones that had not ended yet, and no flush can export those.
  registerTeardownHandlers(provider, inFlight, interactions);

  return {
    forceFlush: () => provider.forceFlush(),
    onInteractionEnd: (listener) => interactions.onInteractionEnd(listener),
  };
}
