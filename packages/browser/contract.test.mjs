/**
 * The browser SDK's half of the drift control.
 *
 * Two things, and only the first is shared with the reference runner:
 *
 *  1. The fixtures, resolved through this package's own `@weft/contract`
 *     import. Proves the workspace wiring works and that a consumer of the
 *     contract gets the same answers the contract's own tests do.
 *
 *  2. That every attribute THIS package emits is classified. That check exists
 *     nowhere else and cannot: `packages/contract` has no idea what the browser
 *     SDK writes, and the layer rule means it must never find out by importing
 *     it. So the dependency runs this way round — the SDK declares its surface
 *     and asserts the contract covers it.
 *
 * Runs under plain node with no stack and no browser, so it belongs in
 * `make test` rather than `make test-e2e`.
 */
import { runConformance, formatResult } from "@weft/contract/conformance";
import { ruleFor } from "@weft/contract";
import { contract, spanFixtures, ruleFixtures } from "@weft/contract/fixtures";
// ./src/attributes.ts, not ./src/index.ts: the attribute names are data and
// that module imports nothing, so this runs under plain node without pulling in
// a browser tracing pipeline that has no DOM to attach to.
import { EMITTED_ATTRIBUTES } from "./src/attributes.ts";

const SCOPE = "@weft/browser";

const c = await contract();
const result = runConformance(c, await spanFixtures(), await ruleFixtures());

// --- every emitted attribute is classified ---------------------------------
//
// Resolved through the same scope this package reports as its instrumentation
// scope, so the @weft/browser override is what gets checked — url.full has to
// resolve to the interaction-root rule here, not the fetch one.
for (const key of EMITTED_ATTRIBUTES) {
  result.checks++;
  const rule = ruleFor(c, "attributes", key, SCOPE);
  if (!rule) {
    result.failures.push({
      fixture: `@weft/browser emits ${key}`,
      detail:
        `    unclassified in contract.json — it will be silently dropped once\n` +
        `    PRO-65 turns default-deny on. Add it to attributes, or to\n` +
        `    overrides["${SCOPE}"] if it means something different here.`,
    });
    continue;
  }
  // An emitted attribute classified `planned` is a contradiction: the SDK is
  // emitting the thing the contract says does not exist yet.
  if (rule.status === "planned") {
    result.failures.push({
      fixture: `@weft/browser emits ${key}`,
      detail: `    classified "planned" but this package emits it — flip it to "required"`,
    });
  }
}

const report = formatResult("contract conformance (@weft/browser)", result);
console.log(report.text);
process.exit(report.ok ? 0 : 1);
