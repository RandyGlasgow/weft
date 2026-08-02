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
import { W3CTraceContextPropagator } from "@opentelemetry/core";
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
      new BatchSpanProcessor(
        new RedactingSpanExporter(
          new OTLPTraceExporter({ url: options.otlpUrl }),
          contract,
          options.onContractDrift,
        ),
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
