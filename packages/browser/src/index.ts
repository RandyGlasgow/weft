/**
 * Interaction-scoped tracing.
 *
 * OpenTelemetry gives you a span per fetch. This gives you a span per
 * interaction: one root opened on user input, held through the resulting
 * request fan-out, closed when the UI settles.
 *
 * "When the UI settles" has no clean answer. Candidate signals: network
 * quiescence, render completion, absence of pending promises. Expect this
 * to be empirical and slightly ugly — that is why it is worth owning.
 */

export {};
