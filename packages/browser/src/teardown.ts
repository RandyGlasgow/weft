/**
 * Teardown: getting the in-flight span out before the page dies.
 *
 * The defect this exists to fix is narrower than it looks. Spans are not lost
 * because the batch processor is mid-tick, and not because the transport can't
 * reach the network during unload — measured, `fetch` with `keepalive: true`
 * (which is what the OTLP exporter already uses) survives document discard
 * fine, and so does `sendBeacon`.
 *
 * They are lost because they have not ENDED yet. `instrumentation-fetch` drains
 * a clone of the response body and then waits a fixed 300ms — see
 * OBSERVER_WAIT_TIME_MS in its `_endSpan` — before calling `span.end()`. Only
 * ended spans reach a SpanProcessor's `onEnd`, so an unended span is not in the
 * batch buffer, is not in the exporter, is nowhere. No flush strategy can
 * export it. Abandon a page 200ms into a fan-out and every `GET` span is
 * missing while the 0ms `click` roots arrive intact — that asymmetry is the
 * whole bug.
 *
 * So the fix is not a better flush. It is to end those spans ourselves, marked
 * as what they are.
 */
import { diag } from "@opentelemetry/api";
import type { Context } from "@opentelemetry/api";
import type {
  ReadableSpan,
  Span,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";

/**
 * Marks a span that did not finish on its own — we ended it at page teardown
 * because the alternative was losing it entirely.
 *
 * `weft.` is this system's attribute prefix, claimed here as the first custom
 * attribute and binding on the Go package and anything downstream. Per
 * docs/attributes.md, changing it later invalidates every stored trace.
 *
 * Deliberately a bare boolean. A reason field can be added later without
 * invalidating anything; a prefix change cannot.
 */
export const ATTR_ABANDONED = "weft.abandoned";

/**
 * Marks a span we ended early whose request had actually COMPLETED — it was
 * only still waiting out instrumentation-fetch's 300ms observer window.
 *
 * These are not abandonments and must not be counted as such: the request
 * succeeded and the user was not left waiting. What is wrong with them is the
 * duration. OTel would have ended them at the response timestamp it captured at
 * the top of `_endSpan`; we end them at teardown, which overstates them by up to
 * that 300ms window. So the duration is an UPPER BOUND, not a measurement.
 *
 * Recovering the true end time is possible — the intended timestamp is the
 * instant `http.response.status_code` is set — but reading it means patching
 * each span's `setAttribute` to observe when an instrumentation writes a
 * particular key. That couples this package to instrumentation internals, in a
 * package already pinned to the OTel 2.x line. Labelling the imprecision is the
 * cheaper honest answer; the attribute is additive, so a sharper end time can be
 * introduced later without invalidating stored traces.
 */
export const ATTR_TRUNCATED = "weft.truncated";

/**
 * Set by instrumentation-fetch at response time, in the same synchronous block
 * that captures the span's intended end time. Its presence is therefore a
 * reliable "this request finished" signal at teardown: it cannot be set while
 * the response body is still draining.
 */
const ATTR_HTTP_RESPONSE_STATUS_CODE = "http.response.status_code";

/**
 * Browsers cap the CUMULATIVE body size of all pending keepalive requests at
 * 64KiB; the OTLP fetch transport budgets 60KB of that. Over the line it turns
 * keepalive off and logs at debug — so the teardown export simply dies, quietly,
 * which is the failure mode most likely to be mistaken for "tracing works".
 *
 * Note the cap is cumulative, not per-request: splitting an oversized payload
 * into smaller batches does not help. Detection is the only honest mitigation
 * at this layer; the fix would be sending less per span.
 */
const KEEPALIVE_BUDGET_BYTES = 60 * 1024;

/** Measured on the web fixture: 4674 bytes for 6 spans. Order-of-magnitude only. */
const APPROX_BYTES_PER_SPAN = 780;

/**
 * Tracks spans that have started but not ended, so teardown can close them.
 *
 * The OTel SDK exposes no registry of live spans, but a SpanProcessor sees
 * every `onStart` and `onEnd`, which is exactly the bookkeeping we need — and
 * `onStart` hands over the writable `Span`, so we can both mark and end it. No
 * monkey-patching of the instrumentations required.
 */
export class InFlightSpanTracker implements SpanProcessor {
  private readonly inFlight = new Set<Span>();

  /** Spans ended since the last flush — the basis of the overflow estimate. */
  private endedSinceFlush = 0;

  onStart(span: Span, _parentContext: Context): void {
    this.inFlight.add(span);
  }

  onEnd(span: ReadableSpan): void {
    // Same object instance the SDK passed to onStart; ReadableSpan is just the
    // narrower view of it.
    this.inFlight.delete(span as unknown as Span);
    this.endedSinceFlush += 1;
  }

  /** Count of spans currently open. */
  get openCount(): number {
    return this.inFlight.size;
  }

  /**
   * End every open span so it can be exported, labelled by WHY it was still open.
   *
   * Two populations get caught here and they are not the same thing:
   *
   *   - No response yet — the user really did leave mid-request. The end time is
   *     now, so the duration says how long they waited before giving up, which
   *     is usually the most interesting number in the whole trace. Exact.
   *
   *   - Response already received, span merely inside the 300ms observer window.
   *     Nothing was abandoned. Ending it now overstates its duration by up to
   *     that window, so it is marked truncated rather than abandoned.
   *
   * Measured on the web fixture, abandoning 200ms into the fan-out: /api/orders
   * and /api/customers had already returned 200 and would normally have recorded
   * ~56ms; /api/analytics had no response at all. Marking all three "abandoned"
   * would have reported two false abandonments and inflated their durations 4-5x.
   *
   * Status is left unset rather than ERROR in both cases — the request did not
   * fail, the page went away. Folding those together corrupts anyone's error rate.
   *
   * Returns the number of spans ended, for the caller's overflow estimate.
   */
  endAllAsAbandoned(): number {
    const spans = [...this.inFlight];
    this.inFlight.clear();

    for (const span of spans) {
      try {
        const completed =
          span.attributes?.[ATTR_HTTP_RESPONSE_STATUS_CODE] !== undefined;
        span.setAttribute(completed ? ATTR_TRUNCATED : ATTR_ABANDONED, true);
        span.end();
      } catch (err) {
        // One uncooperative span must not stop the rest from being exported.
        diag.warn("weft: failed to end span at teardown", err);
      }
    }
    return spans.length;
  }

  /**
   * Warn if the pending payload is near the keepalive budget, since crossing it
   * silently disables keepalive and loses the export.
   *
   * An estimate, not a measurement — the serialized payload is built inside the
   * exporter where we cannot see it. It is deliberately loud: by the time this
   * matters, data is being dropped.
   */
  checkExportBudget(): void {
    const estimate = this.endedSinceFlush * APPROX_BYTES_PER_SPAN;
    if (estimate > KEEPALIVE_BUDGET_BYTES * 0.9) {
      const msg =
        `weft: teardown payload ~${(estimate / 1024).toFixed(0)}KB from ` +
        `${this.endedSinceFlush} spans, at or over the ${KEEPALIVE_BUDGET_BYTES / 1024}KB ` +
        `cumulative keepalive budget. The browser will disable keepalive and this ` +
        `export will be dropped. Reduce spans or attributes per interaction.`;
      diag.error(msg);
      // diag has no logger registered by default, and the entire point of this
      // check is that the failure is otherwise invisible.
      console.warn(msg);
    }
  }

  /** Called on flush; the pending-payload estimate starts over. */
  noteFlushed(): void {
    this.endedSinceFlush = 0;
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    this.inFlight.clear();
    return Promise.resolve();
  }
}

/** What `registerTeardownHandlers` needs from the provider. */
export interface Flushable {
  forceFlush(): Promise<void>;
}

/** What `registerTeardownHandlers` needs from the interaction tracker. */
export interface Settleable {
  /** Close interactions that are already finished and merely awaiting quiescence. */
  settleQuiescent(): void;
}

/**
 * Wire the teardown signals.
 *
 * The two signals do deliberately different things, and conflating them is the
 * trap here:
 *
 * - `visibilitychange` → hidden also fires on tab switch, app switch and screen
 *   lock. Flushing already-ended spans then is safe and repeatable. Force-ending
 *   in-flight spans would truncate perfectly healthy requests every time a user
 *   changed tabs, and the real completion would then be ignored as a double-end.
 *   So: flush only.
 *
 * - `pagehide` with `persisted === false` is genuinely terminal. That is the only
 *   place we force-end.
 *
 * - `pagehide` with `persisted === true` means bfcache; the page may well come
 *   back and its requests may still complete. Flush, don't truncate.
 *
 * KNOWN GAP: mobile Safari frequently never fires `pagehide` at all. There,
 * buffered spans still flush on hidden — the bulk of the data — but a request
 * genuinely in flight at abandonment is unrecoverable. Closing that needs a
 * real-device lane; no test in this repo (Chromium via Playwright) can exercise
 * it, and unverifiable machinery for it would rot. Tracked separately.
 */
export function registerTeardownHandlers(
  provider: Flushable,
  tracker: InFlightSpanTracker,
  interactions: Settleable,
): void {
  let terminated = false;

  const flush = (): void => {
    tracker.checkExportBudget();
    void provider.forceFlush();
    tracker.noteFlushed();
  };

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });

  window.addEventListener("pagehide", (event: PageTransitionEvent) => {
    if (event.persisted) {
      // Into the bfcache. The page may resume and its requests complete.
      flush();
      return;
    }
    // Terminal. `pagehide` can fire more than once across a page's life, and
    // ending an already-ended span is a no-op the SDK logs about; guard anyway.
    if (terminated) return;
    terminated = true;

    // Order matters twice over.
    //
    // Interactions first: one that finished a moment ago is still open, only
    // because it is inside its settle window. Left to the force-end path below
    // it would be marked `weft.abandoned` — an abandonment that did not happen,
    // the exact false positive this file's two-marker split exists to prevent.
    // Closing it here ends it at its real end time and unmarked. Interactions
    // with requests genuinely in flight are deliberately NOT settled here; they
    // fall through and are marked, because they really were abandoned.
    interactions.settleQuiescent();

    // Then the open spans, BEFORE the flush, so they land in the batch buffer
    // and go out in the same flush rather than a flush later that never comes.
    tracker.endAllAsAbandoned();
    flush();
  });
}
