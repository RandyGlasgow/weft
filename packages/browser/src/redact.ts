/**
 * Contract enforcement for the browser, applied by wrapping the **exporter**.
 *
 * # Why not a SpanProcessor
 *
 * PRO-64 and PRO-65 were both written expecting a contract-driven
 * `SpanProcessor`. Two things are wrong with that here.
 *
 * The first is the one PRO-64's own ticket flagged: OTel JS 2.x hands `onEnd` a
 * `ReadableSpan`, and every field on it is `readonly`. In practice `Span._end()`
 * calls `this._spanProcessor.onEnd(this)` — it passes the live span — so
 * mutating it does work. It is still the wrong seam: `readonly` is the API
 * telling you not to, and a processor that mutates shared state which later
 * processors also observe makes registration order load-bearing.
 *
 * The second is fatal on its own. `exception.message` is not a span attribute.
 * `recordException()` calls `addEvent(ExceptionEventName, attributes)`, so the
 * payload lives on an **event**, and a processor projecting `span.attributes`
 * through `applySpan` would report clean while shipping all of it.
 *
 * So redaction happens at the exporter. `ReadableSpan` in JS is a purely
 * structural interface with no guard on it, which means a substituted plain
 * object satisfies it completely — nothing is mutated, the original span is
 * untouched, and the redacted copy is the only thing that can reach the network.
 *
 * # This is deliberately not what packages/go does
 *
 * Go cannot do it this way. Its `ReadOnlySpan` carries an unexported `private()`
 * method, so no substitute can be constructed outside the SDK, and its `OnEnd`
 * receives an immutable snapshot. The Go side therefore wraps the trace **API**
 * one layer higher. One contract, two seams, for a reason that is a property of
 * each SDK rather than a preference. See ADR-0005.
 *
 * # What this does not cover
 *
 * Resource attributes. They are classified in the contract's `resource` table
 * and enforced at the collector instead, because in Go the resource is attached
 * to the SDK provider and never passes through the API wrapper at all — so
 * doing it in the SDKs would cover one runtime and not the other. The collector
 * sees every service's resource uniformly, which is the right place for a rule
 * that has to hold for all of them.
 */
import { diag } from "@opentelemetry/api";
import type { Attributes, SpanStatus } from "@opentelemetry/api";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import type { ExportResult } from "@opentelemetry/core";
import {
  applyEvent,
  applySpan,
  applyStatusDescription,
  type AttrValue,
  type Contract,
  type Drift,
} from "@weft/contract";

/**
 * Reports contract drift. Default-deny drops unclassified attributes, and the
 * whole point of reporting is that the drop is never silent.
 */
export type DriftListener = (drift: Drift) => void;

/**
 * Reports each distinct drift once per page and then stays quiet.
 *
 * An unclassified attribute is a fact about the build, not about one span, so
 * per-span reporting would bury the signal it exists to raise. Routed through
 * OTel's `diag` rather than `console` — it is the channel the rest of the
 * pipeline already reports on, and it is the consumer's to configure (ADR-0001).
 */
export const defaultDriftListener = (): DriftListener => {
  const seen = new Set<string>();
  return (drift) => {
    const key = `${drift.kind}|${drift.key}|${drift.scope ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    diag.warn(
      `weft contract drift: ${drift.kind} ${drift.key}` +
        `${drift.scope ? ` (scope ${drift.scope})` : ""}${drift.detail ? ` — ${drift.detail}` : ""}`,
    );
  };
};

/**
 * The contract's `AttrValue` is `string | number | boolean`; OTel's `Attributes`
 * also allows arrays and `undefined`.
 *
 * The mismatch is safe in exactly one direction and it is worth being precise
 * about which. A `keep` rule returns the value untouched — the contract never
 * inspects it — and every derive builtin type-checks its input and declines what
 * it does not recognise, so an array reaching one is dropped rather than
 * mangled. `undefined` is skipped here because an absent attribute and one
 * explicitly set to `undefined` are the same thing on the wire.
 *
 * Recorded as unsettled in ADR-0005: the contract has no way to *classify* an
 * array-valued attribute differently from a scalar one, and none of the
 * attributes we emit today are arrays.
 */
const toContractAttrs = (attributes: Attributes): Record<string, AttrValue> => {
  const out: Record<string, AttrValue> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value === undefined) continue;
    out[key] = value as AttrValue;
  }
  return out;
};

/**
 * A `SpanExporter` that applies the contract to every span on its way out.
 *
 * Wraps another exporter rather than replacing it, so the transport stays
 * whatever the consumer configured.
 */
export class RedactingSpanExporter implements SpanExporter {
  readonly #inner: SpanExporter;
  readonly #contract: Contract;
  readonly #onDrift: DriftListener;

  constructor(inner: SpanExporter, contract: Contract, onDrift: DriftListener = defaultDriftListener()) {
    this.#inner = inner;
    this.#contract = contract;
    this.#onDrift = onDrift;
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    this.#inner.export(spans.map((span) => this.#redact(span)), resultCallback);
  }

  shutdown(): Promise<void> {
    return this.#inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.#inner.forceFlush?.() ?? Promise.resolve();
  }

  #redact(span: ReadableSpan): ReadableSpan {
    // Instrumentation scope is what selects contract overrides: `url.full` means
    // the page on a @weft/browser interaction root and a request URL on a fetch
    // span, and the two derive to different keys.
    const scope = span.instrumentationScope.name;

    const spanAttrs = applySpan(this.#contract, {
      scope,
      attributes: toContractAttrs(span.attributes),
    });
    spanAttrs.drift.forEach(this.#onDrift);

    const events = span.events.map((event) => {
      if (!event.attributes) return event;
      const applied = applyEvent(this.#contract, {
        scope,
        attributes: toContractAttrs(event.attributes),
      });
      applied.drift.forEach(this.#onDrift);
      // The event itself survives: default-deny governs the attributes, not the
      // existence of the event. An `exception` event stripped to its type still
      // tells you something threw.
      return { ...event, attributes: applied.wire as Attributes };
    });

    const links = span.links.map((link) => {
      if (!link.attributes) return link;
      const applied = applySpan(this.#contract, {
        scope,
        attributes: toContractAttrs(link.attributes),
      });
      applied.drift.forEach(this.#onDrift);
      return { ...link, attributes: applied.wire as Attributes };
    });

    const message = applyStatusDescription(this.#contract, span.status.message ?? "");
    const status: SpanStatus = message
      ? { code: span.status.code, message }
      : { code: span.status.code };

    // A fresh object rather than a spread of `span`: a spread would copy any
    // extra own properties the SDK happens to hang on the instance, and the
    // point of substituting is that only listed fields travel.
    return {
      name: span.name,
      kind: span.kind,
      spanContext: () => span.spanContext(),
      parentSpanContext: span.parentSpanContext,
      startTime: span.startTime,
      endTime: span.endTime,
      status,
      attributes: spanAttrs.wire as Attributes,
      links,
      events,
      duration: span.duration,
      ended: span.ended,
      resource: span.resource,
      instrumentationScope: span.instrumentationScope,
      // Passed through unchanged on purpose. These count attributes dropped
      // because a *limit* was reached; ours were dropped by policy. Folding the
      // two together would report a capacity problem that does not exist and
      // would hide one that did. Policy drops are reported through onDrift.
      droppedAttributesCount: span.droppedAttributesCount,
      droppedEventsCount: span.droppedEventsCount,
      droppedLinksCount: span.droppedLinksCount,
    };
  }
}
