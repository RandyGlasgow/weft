/**
 * Every attribute name this package writes, and nothing else.
 *
 * Deliberately dependency-free — no OpenTelemetry, no DOM, no imports at all.
 * These names are data, and a consumer that wants to know what this SDK emits
 * (to build an allowlist, or to check it against `@weft/contract`) should not
 * have to load a browser tracing pipeline to find out. `contract.test.mjs`
 * imports this module under plain node for exactly that reason.
 *
 * Spellings are binding. Changing one invalidates every stored trace and every
 * classification in `contract.json`; see `docs/attributes.md`.
 */

/**
 * Marks the root of a logical interaction.
 *
 * Absence of a parent already implies "root", but only within a complete trace.
 * Anything reading a slice of a span stream — the harness sink, a downstream
 * processor — sees parentless spans that are merely spans whose parent has not
 * arrived. A positive marker is the difference between "this is an interaction"
 * and "I have not received the parent yet".
 */
export const ATTR_INTERACTION = "weft.interaction";

/**
 * Marks an interaction that hit the duration cap instead of going quiet.
 *
 * Its end time is the cap, not a measurement — so its duration is a floor, and
 * the spans it contains are whatever had happened by then. Without this a capped
 * root is indistinguishable from one that genuinely took that long.
 */
export const ATTR_UNSETTLED = "weft.interaction.unsettled";

/**
 * Marks a span that did not finish on its own — we ended it at page teardown
 * because the alternative was losing it entirely. On a fetch span it means the
 * request had no response when the page went away; on an interaction root, that
 * the interaction still had requests in flight. The user really did leave
 * mid-request, and the duration is how long they waited before giving up —
 * usually the most interesting number in the whole trace. Exact.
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
 * Measured on the web fixture, abandoning 200ms into the fan-out: two of the
 * three spans caught at teardown are truncated, not abandoned. Folding them
 * together would report two false abandonments and inflate their durations 4-5x.
 *
 * Recovering the true end time is possible — the intended timestamp is the
 * instant `http.response.status_code` is set — but reading it means patching
 * each span's `setAttribute` to observe when an instrumentation writes a
 * particular key. That couples this package to instrumentation internals, in a
 * package already pinned to the OTel 2.x line. Labelling the imprecision is the
 * cheaper honest answer; the attribute is additive, so a sharper end time can be
 * introduced later without invalidating stored traces. See ADR-0002.
 */
export const ATTR_TRUNCATED = "weft.truncated";

/**
 * Attribute names as `@opentelemetry/instrumentation-user-interaction` emitted
 * them.
 *
 * Unprefixed on purpose. The interaction root is ours now (ADR-0003) but these
 * keep the spelling the upstream package used, because nothing downstream
 * should have to know the root changed hands.
 *
 * `url.full` is the one key whose meaning depends on which span carries it: on
 * an interaction root it is the page the user was on, on a fetch span it is the
 * request URL. `contract.json` resolves that with a scope override — a click is
 * not an HTTP request, so the root derives `page.route` rather than `http.route`.
 */
export const ATTR_EVENT_TYPE = "event_type";
export const ATTR_TARGET_ELEMENT = "target_element";
export const ATTR_TARGET_XPATH = "target_xpath";
export const ATTR_URL_FULL = "url.full";

/**
 * The package's full emitted surface.
 *
 * Assembled from the constants rather than restated, so it cannot fall out of
 * step with them. `contract.test.mjs` fails if anything here is unclassified in
 * `@weft/contract` — without that, adding an attribute to the SDK and forgetting
 * the contract means it is silently dropped the moment PRO-65 turns default-deny
 * on, and the symptom looks like an instrumentation bug rather than a missing
 * line of JSON.
 */
export const EMITTED_ATTRIBUTES: readonly string[] = [
  ATTR_INTERACTION,
  ATTR_UNSETTLED,
  ATTR_ABANDONED,
  ATTR_TRUNCATED,
  ATTR_EVENT_TYPE,
  ATTR_TARGET_ELEMENT,
  ATTR_TARGET_XPATH,
  ATTR_URL_FULL,
];
