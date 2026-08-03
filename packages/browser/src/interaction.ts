/**
 * The interaction root: one span per logical interaction, held open through the
 * request fan-out it causes.
 *
 * WHY THIS IS OURS AND NOT `@opentelemetry/instrumentation-user-interaction`.
 *
 * That library opens one root span per *listener invocation*, not per DOM event.
 * A React page has three click listeners (delegated capture and bubble on the
 * root container, plus one on the button), so one physical click produced three
 * root spans with three different trace IDs, identical to the microsecond, and
 * only one of them — whichever listener happened to run the handler — held the
 * fetches. Measured: 212 orphan roots across 106 traces, dead stable, because
 * the count is *listeners minus the winner*. Add a click listener anywhere and
 * it goes up.
 *
 * The library does dedupe — but only on the code path we cannot use. It has two:
 *
 *   `_patchAddEventListener` keys off the event object, so later listeners for
 *   the same event nest under the first. One trace.
 *
 *   `_patchZoneRunTask` calls `_createSpan(target, task.eventName)` with no
 *   parent and no event map, and a span created with no parent context is a
 *   root. Three listeners, three roots.
 *
 * Zone is the path taken whenever `Zone` is on `window`, and we register
 * `ZoneContextManager` deliberately — it is the only thing that keeps the active
 * span attached across `fetch()`'s async boundary, without which the backend
 * spans do not nest at all. So the context manager that makes cross-service
 * nesting work is the same one that disables interaction-root dedup. ADR-0001
 * recorded that tension; ADR-0003 resolves it, and this file is the resolution:
 *
 *   the dedup belongs at the listener layer and the async propagation belongs at
 *   the zone layer, and patching `addEventListener` gets both.
 *
 * Our wrapper sits above zone.js's own `addEventListener` patch. It keys a
 * WeakMap on the event object, so every listener for one click receives the SAME
 * root span, and it runs each listener inside `context.with(root)` — which under
 * `ZoneContextManager` forks a zone, so anything async the handler starts still
 * sees the root. Nothing about zone.js internals is touched.
 *
 * `shouldPreventSpanCreation` was the cheap alternative and does not work: the
 * hook fires *after* `tracer.startSpan`, so every suppressed listener leaves a
 * span that has started and will never end. Under the teardown tracker from
 * PRO-61 those get force-ended and exported as bogus `weft.abandoned` roots —
 * the config hook trades three honest roots for three dishonest ones.
 */
import { context, trace, ROOT_CONTEXT, diag } from "@opentelemetry/api";
import type { HrTime, Span, Tracer } from "@opentelemetry/api";
import { hrTime, hrTimeDuration, hrTimeToMilliseconds } from "@opentelemetry/core";
import { getElementXPath } from "@opentelemetry/sdk-trace-web";
import type {
  ReadableSpan,
  Span as SdkSpan,
  SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
// Names and their rationale live in ./attributes, which imports nothing.
import {
  ATTR_INTERACTION,
  ATTR_UNSETTLED,
  ATTR_EVENT_TYPE,
  ATTR_TARGET_ELEMENT,
  ATTR_TARGET_XPATH,
  ATTR_URL_FULL,
} from "./attributes";

export {
  ATTR_INTERACTION,
  ATTR_UNSETTLED,
  ATTR_EVENT_TYPE,
  ATTR_TARGET_ELEMENT,
  ATTR_TARGET_XPATH,
  ATTR_URL_FULL,
};

/**
 * How long a trace must have no open spans before its root is closed.
 *
 * The error is asymmetric, so this errs long. Too short splits one interaction
 * into a root plus a pile of orphans — exactly the defect this file exists to
 * remove. Too long only delays the export, because the root's end time comes
 * from its last child rather than from the moment the timer fires, so the wait
 * never lands in a duration.
 *
 * `instrumentation-fetch` already holds each fetch span open for 300 ms past the
 * response, which masks gaps in a request waterfall for free. 500 ms on top of
 * that tolerates roughly 800 ms of dead air inside one interaction.
 */
const DEFAULT_SETTLE_MS = 500;

/**
 * Hard ceiling on how long a root stays open.
 *
 * Quiescence is not guaranteed to arrive. A handler that starts a poll, a
 * retry loop, or a stream keeps scheduling work in the interaction's zone, so
 * new spans keep joining the trace and the settle timer never survives to fire.
 * Without a cap that root stays open until the page dies and then exports as an
 * abandonment that never happened.
 */
const DEFAULT_MAX_DURATION_MS = 30_000;

/** What a consumer is told when an interaction closes. No SDK types leak. */
export interface InteractionEnd {
  traceId: string;
  spanId: string;
  /** The event that opened it, e.g. `"click"`. */
  name: string;
  /** Interaction start to the end of its last span. */
  durationMs: number;
  /** False when the interaction hit the duration cap instead of going quiet. */
  settled: boolean;
}

export type InteractionEndListener = (interaction: InteractionEnd) => void;

export interface InteractionOptions {
  /** DOM event types that open an interaction root. Default `["click"]`. */
  events?: string[];
  /** Quiet period before a root closes. Default 500 ms. */
  settleMs?: number;
  /** Ceiling on a root's lifetime. Default 30 s. */
  maxDurationMs?: number;
}

/** `a` is strictly later than `b`. Compared field-wise: nanoseconds since the epoch overflow a double. */
function isLater(a: HrTime, b: HrTime): boolean {
  return a[0] === b[0] ? a[1] > b[1] : a[0] > b[0];
}

interface Interaction {
  root: Span;
  rootSpanId: string;
  traceId: string;
  startTime: HrTime;
  /** End of the latest span in this trace to have ended; the root's end time. */
  lastEnd: HrTime;
  /** Spans started in this trace and not yet ended, excluding the root. */
  open: number;
  settleTimer?: ReturnType<typeof setTimeout>;
  capTimer?: ReturnType<typeof setTimeout>;
  ended: boolean;
}

/**
 * Holds interaction roots open until their subtree goes quiet, then closes them.
 *
 * A `SpanProcessor` sees every span start and end with its trace ID, which is
 * all "has this interaction finished" needs. Since the root is the only root of
 * its trace, every other span in that trace descends from it, so counting by
 * trace ID and counting descendants are the same thing — no tree walking.
 *
 * THE ROOT'S END TIME IS ITS LAST CHILD'S END TIME, NOT THE MOMENT WE NOTICE.
 * That is the difference between an interaction duration and an interaction
 * duration plus 800 ms of instrument. `instrumentation-fetch` captures its end
 * timestamp at response time and only calls `span.end(endTime)` 300 ms later, so
 * child end times are honest and the root inherits that honesty. It also keeps
 * the settle window out of every root duration, which matters for PRO-63: a
 * timer-derived duration would put jitter into the one number the determinism
 * gate compares.
 */
export class InteractionTracker implements SpanProcessor {
  private readonly byTrace = new Map<string, Interaction>();
  private readonly listeners = new Set<InteractionEndListener>();
  private readonly settleMs: number;
  private readonly maxDurationMs: number;

  constructor(options: InteractionOptions = {}) {
    this.settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
    this.maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_DURATION_MS;
  }

  /**
   * Take ownership of a freshly started root span.
   *
   * Called after `startSpan`, so the root's own `onStart` has already run and
   * found no registration — which is how the root avoids counting itself as one
   * of its own children.
   */
  begin(root: Span, startTime: HrTime): void {
    const ctx = root.spanContext();
    const interaction: Interaction = {
      root,
      rootSpanId: ctx.spanId,
      traceId: ctx.traceId,
      startTime,
      lastEnd: startTime,
      open: 0,
      ended: false,
    };
    this.byTrace.set(ctx.traceId, interaction);
    interaction.capTimer = setTimeout(
      () => this.finish(interaction, hrTime(), false),
      this.maxDurationMs,
    );
    // A click that starts nothing still gets a root, and with no children its
    // end time is its start time — a zero-duration span. Deliberate: a click
    // that did nothing is a real user action, and making root count depend on
    // whether the handler did any work would put the UI's behaviour back into
    // the tree shape, which is the property this whole issue is about removing.
    this.armSettle(interaction);
  }

  /**
   * THE ROOT'S START TIME IS ITS EARLIEST CHILD'S START TIME, when that is
   * earlier than the click's — the mirror of the end-time rule above.
   *
   * Without this the root's start comes from `hrTime()` in the click listener
   * while its children's come from `instrumentation-fetch`, which back-dates a
   * fetch span from the browser's resource-timing entry. Two clocks, and they
   * disagree by fractions of a millisecond, so which one is "first" is a coin
   * flip. PRO-74 measured the root starting 0.3–0.6 ms AFTER its own child on 3
   * of 6 consecutive interactions — a parent that begins after its child, which
   * is false about the world and red under the determinism gate's timing
   * invariant.
   *
   * A tolerance would have hidden it. It is fixed here instead, because the
   * defect is real: PRO-62 says a root's duration is the interaction's, and that
   * was only true at the end. Now it is true at both ends, by construction, and
   * the gate needs no threshold to believe it.
   *
   * A childless click is untouched — `onStart` never fires for it — so it keeps
   * its zero duration.
   */
  onStart(span: SdkSpan): void {
    const interaction = this.byTrace.get(span.spanContext().traceId);
    if (!interaction || interaction.ended) return;
    interaction.open += 1;
    if (isLater(interaction.startTime, span.startTime)) {
      interaction.startTime = span.startTime;
      // The root has not been exported yet — it exports on `end()` — so its
      // recorded start is still ours to correct. `startTime` is declared
      // readonly on ReadableSpan, which is a promise to consumers rather than to
      // the processor that owns the span; the cast says that deliberately.
      (interaction.root as unknown as { startTime: HrTime }).startTime = span.startTime;
    }
    this.clearSettle(interaction);
  }

  onEnd(span: ReadableSpan): void {
    const interaction = this.byTrace.get(span.spanContext().traceId);
    if (!interaction || interaction.ended) return;
    if (span.spanContext().spanId === interaction.rootSpanId) return;
    interaction.open -= 1;
    if (isLater(span.endTime, interaction.lastEnd)) {
      interaction.lastEnd = span.endTime;
    }
    if (interaction.open <= 0) this.armSettle(interaction);
  }

  /**
   * Close every interaction whose subtree is already quiet, at its true end time.
   *
   * Called at teardown, BEFORE in-flight spans are force-ended. Without it, an
   * interaction that finished 100 ms before the user navigated away would still
   * be inside its settle window, get caught by the force-end path, and be
   * exported as `weft.abandoned` — reporting an abandonment that did not happen,
   * which is precisely the false positive PRO-61 went out of its way to avoid.
   *
   * Interactions that still have spans in flight are left alone: those really
   * were abandoned, and the teardown path marks them correctly.
   */
  settleQuiescent(): void {
    for (const interaction of [...this.byTrace.values()]) {
      if (interaction.open <= 0) this.finish(interaction, interaction.lastEnd, true);
    }
  }

  /**
   * Observe interactions as they close.
   *
   * A capability, not a test hook (ADR-0001): "this interaction is over, and
   * here is what it cost" is a thing a real consumer wants — to flush before a
   * deliberate teardown, or to report interaction latency. Returns an
   * unsubscribe.
   */
  onInteractionEnd(listener: InteractionEndListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private armSettle(interaction: Interaction): void {
    this.clearSettle(interaction);
    interaction.settleTimer = setTimeout(
      () => this.finish(interaction, interaction.lastEnd, true),
      this.settleMs,
    );
  }

  private clearSettle(interaction: Interaction): void {
    if (interaction.settleTimer !== undefined) {
      clearTimeout(interaction.settleTimer);
      interaction.settleTimer = undefined;
    }
  }

  private finish(interaction: Interaction, endTime: HrTime, settled: boolean): void {
    if (interaction.ended) return;
    interaction.ended = true;
    this.clearSettle(interaction);
    if (interaction.capTimer !== undefined) clearTimeout(interaction.capTimer);
    // Deregister before ending: `end()` re-enters this processor's `onEnd`, and
    // any span that joins the trace afterwards is past saving anyway.
    this.byTrace.delete(interaction.traceId);

    if (!settled) interaction.root.setAttribute(ATTR_UNSETTLED, true);
    interaction.root.end(endTime);

    const ended: InteractionEnd = {
      traceId: interaction.traceId,
      spanId: interaction.rootSpanId,
      name: (interaction.root as unknown as ReadableSpan).name,
      durationMs: hrTimeToMilliseconds(hrTimeDuration(interaction.startTime, endTime)),
      settled,
    };
    for (const listener of this.listeners) {
      try {
        listener(ended);
      } catch (err) {
        // A consumer's callback must not take down the tracing pipeline.
        diag.warn("weft: interaction listener threw", err);
      }
    }
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    for (const interaction of this.byTrace.values()) {
      this.clearSettle(interaction);
      if (interaction.capTimer !== undefined) clearTimeout(interaction.capTimer);
    }
    this.byTrace.clear();
    this.listeners.clear();
    return Promise.resolve();
  }
}

// --- the listener patch -----------------------------------------------------

type Listener = EventListenerOrEventListenerObject;

/**
 * Registered wrappers, so `removeEventListener(type, theOriginalListener)` still
 * works after we substituted our own function for it.
 *
 * Keyed listener → type → target → capture. The capture flag is part of the key
 * because `addEventListener` treats capture and bubble as two independent
 * registrations; a map that omits it silently collapses React's delegated
 * capture and bubble listeners into one whenever they happen to be the same
 * function, and one of the two never reaches the DOM.
 */
type WrapperIndex = WeakMap<
  Listener,
  Map<string, WeakMap<EventTarget, Map<boolean, EventListener>>>
>;

function isCapture(options?: boolean | AddEventListenerOptions): boolean {
  return typeof options === "object" && options !== null
    ? options.capture === true
    : options === true;
}

function invoke(listener: Listener, thisArg: EventTarget, event: Event): unknown {
  return typeof listener === "function"
    ? listener.call(thisArg, event)
    : listener.handleEvent(event);
}

/**
 * Open an interaction root per DOM event and run every listener inside it.
 *
 * MUST be called before the application registers any listener — the same
 * ordering requirement `FetchInstrumentation` has, and for the same reason. A
 * listener registered before this runs is not wrapped, so if that listener is
 * the one that issues requests they become parentless roots.
 */
export function instrumentUserInteractions(
  tracer: Tracer,
  tracker: InteractionTracker,
  options: InteractionOptions = {},
): void {
  const events = new Set(options.events ?? ["click"]);
  const rootForEvent = new WeakMap<Event, Span>();
  const wrappers: WrapperIndex = new WeakMap();

  // Every browser we support has EventTarget; the split mirrors the upstream
  // instrumentation, whose comment records IE 11 as the reason.
  const targets: EventTarget[] = window.EventTarget
    ? [EventTarget.prototype]
    : [Node.prototype, Window.prototype];

  const getWrapper = (
    target: EventTarget,
    type: string,
    listener: Listener,
    capture: boolean,
  ): EventListener | undefined =>
    wrappers.get(listener)?.get(type)?.get(target)?.get(capture);

  const setWrapper = (
    target: EventTarget,
    type: string,
    listener: Listener,
    capture: boolean,
    wrapper: EventListener,
  ): void => {
    let byType = wrappers.get(listener);
    if (!byType) wrappers.set(listener, (byType = new Map()));
    let byTarget = byType.get(type);
    if (!byTarget) byType.set(type, (byTarget = new WeakMap()));
    let byCapture = byTarget.get(target);
    if (!byCapture) byTarget.set(target, (byCapture = new Map()));
    byCapture.set(capture, wrapper);
  };

  const dropWrapper = (
    target: EventTarget,
    type: string,
    listener: Listener,
    capture: boolean,
  ): void => {
    wrappers.get(listener)?.get(type)?.get(target)?.delete(capture);
  };

  /**
   * The root for this event, created on the first listener to see it and reused
   * by every later one. `event.target` — not `currentTarget` — so all three
   * listeners describe the element the user actually hit rather than wherever
   * each listener happens to be mounted.
   */
  const rootFor = (event: Event, type: string): Span | undefined => {
    const existing = rootForEvent.get(event);
    if (existing) return existing;

    const element = event.target;
    if (!(element instanceof HTMLElement)) return undefined;

    // An explicit start time, so the tracker can close a childless interaction
    // at exactly its start rather than approximating zero.
    const startTime = hrTime();
    const root = tracer.startSpan(
      type,
      {
        startTime,
        attributes: {
          [ATTR_INTERACTION]: true,
          [ATTR_EVENT_TYPE]: type,
          [ATTR_TARGET_ELEMENT]: element.tagName,
          [ATTR_TARGET_XPATH]: getElementXPath(element, true),
          [ATTR_URL_FULL]: window.location.href,
        },
      },
      // ROOT_CONTEXT, never the active context. An interaction is a root by
      // definition, and inheriting whatever happened to be active — a previous
      // interaction still inside its settle window, say — would make the tree
      // shape depend on timing.
      ROOT_CONTEXT,
    );
    rootForEvent.set(event, root);
    tracker.begin(root, startTime);
    return root;
  };

  for (const target of targets) {
    const originalAdd = target.addEventListener as EventTarget["addEventListener"];
    const originalRemove = target.removeEventListener as EventTarget["removeEventListener"];

    target.addEventListener = function (
      this: EventTarget,
      type: string,
      listener: Listener | null,
      options?: boolean | AddEventListenerOptions,
    ): void {
      // Everything we do not instrument passes through untouched — no wrapper,
      // no bookkeeping, no retained reference.
      if (!listener || !events.has(type)) {
        return originalAdd.call(this, type, listener, options);
      }
      const capture = isCapture(options);
      const already = getWrapper(this, type, listener, capture);
      if (already) {
        // Same (target, type, listener, capture) as an existing registration.
        // Re-register the same wrapper and let the DOM's own dedup handle it,
        // rather than dropping the call — the caller asked for a registration
        // and swallowing it is how a listener silently goes missing.
        return originalAdd.call(this, type, already, options);
      }

      const once =
        typeof options === "object" && options !== null && options.once === true;
      const self = this;
      const wrapper: EventListener = function (this: EventTarget, event: Event) {
        // `once` means the browser has just detached the wrapper; forget it too,
        // or re-adding the same listener later resolves to a dead registration.
        if (once) dropWrapper(self, type, listener, capture);
        const root = rootFor(event, type);
        if (!root) return invoke(listener, this, event);
        return context.with(trace.setSpan(context.active(), root), () =>
          invoke(listener, this, event),
        );
      };

      setWrapper(this, type, listener, capture, wrapper);
      return originalAdd.call(this, type, wrapper, options);
    } as EventTarget["addEventListener"];

    target.removeEventListener = function (
      this: EventTarget,
      type: string,
      listener: Listener | null,
      options?: boolean | EventListenerOptions,
    ): void {
      if (!listener || !events.has(type)) {
        return originalRemove.call(this, type, listener, options);
      }
      const capture = isCapture(options);
      const wrapper = getWrapper(this, type, listener, capture);
      if (!wrapper) return originalRemove.call(this, type, listener, options);
      dropWrapper(this, type, listener, capture);
      return originalRemove.call(this, type, wrapper, options);
    } as EventTarget["removeEventListener"];
  }
}
