/**
 * Reference runner. Needs no stack and no browser — it is a pure function over
 * checked-in JSON, which is why it belongs in `make test` rather than
 * `make test-e2e`.
 *
 * `packages/browser` and `packages/go` run the same fixtures against their own
 * implementations. If this passes and one of those fails, the contract is fine
 * and that SDK has drifted — which is the whole diagnostic value of running one
 * fixture set through more than one runtime.
 */
import { runConformance, formatResult } from "./src/conformance.ts";
import { contract, spanFixtures, ruleFixtures } from "./fixtures/index.mjs";

const result = runConformance(await contract(), await spanFixtures(), await ruleFixtures());
const report = formatResult("contract conformance (reference)", result);
console.log(report.text);
process.exit(report.ok ? 0 : 1);
