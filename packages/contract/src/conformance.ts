/**
 * The drift control.
 *
 * One set of fixtures, executed by every runtime that implements the contract.
 * `packages/browser` and `packages/go` each run the wire half against their own
 * implementation; `harness/` runs the identity half. Nothing is generated into
 * any of them — the agreement is proved by shared fixtures rather than by
 * shared code, which is what makes a fourth SDK a day of work instead of a
 * re-derivation.
 *
 * The Go implementation is a genuinely independent second implementation, which
 * is the point: TypeScript and Go disagree about URL parsing, regex dialects and
 * map ordering, and every one of those disagreements is a place the two SDKs
 * could silently canonicalize differently.
 */
import {
  applyEvent,
  applyResource,
  applySpan,
  auditRun,
  isFailure,
  validate,
  BUILTINS,
  type AttrValue,
  type Contract,
  type DeriveRule,
  type Drift,
} from "./index.ts";

export interface SpanFixture {
  name: string;
  why?: string;
  scope?: string;
  /**
   * Defaults to `attributes`. `event` reads the same table as `attributes` —
   * the key namespace is flat — but routes through `applyEvent`, so a fixture
   * declares which surface it is describing and the exception cases cannot
   * silently start passing through `applySpan`.
   */
  table?: "attributes" | "resource" | "event";
  attributes: Record<string, AttrValue>;
  expect: {
    wire: Record<string, AttrValue>;
    identity: Record<string, AttrValue>;
    /** Compared as an unordered multiset of kind+key. Omitted means none. */
    drift?: { kind: string; key: string }[];
  };
}

export interface RuleFixture {
  rule: string;
  why?: string;
  /** `out: null` means the builtin is expected to decline. */
  cases: { in: AttrValue; out: AttrValue | null; why?: string }[];
}

export interface Failure {
  fixture: string;
  detail: string;
}

export interface Result {
  checks: number;
  failures: Failure[];
  /** Drift that is recorded rather than fatal — known gaps, still surfaced. */
  gaps: Drift[];
}

const sortedEntries = (o: Record<string, AttrValue>) =>
  Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

function diffAttrs(
  label: string,
  actual: Record<string, AttrValue>,
  expected: Record<string, AttrValue>,
): string | undefined {
  const a = JSON.stringify(sortedEntries(actual));
  const e = JSON.stringify(sortedEntries(expected));
  if (a === e) return undefined;

  const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
  const lines: string[] = [];
  for (const k of [...keys].sort()) {
    const av = actual[k];
    const ev = expected[k];
    if (JSON.stringify(av) === JSON.stringify(ev)) continue;
    if (!(k in actual)) lines.push(`      missing  ${k} = ${JSON.stringify(ev)}`);
    else if (!(k in expected)) lines.push(`      extra    ${k} = ${JSON.stringify(av)}`);
    else lines.push(`      differs  ${k}: got ${JSON.stringify(av)}, want ${JSON.stringify(ev)}`);
  }
  return `${label}\n${lines.join("\n")}`;
}

function diffDrift(actual: Drift[], expected: { kind: string; key: string }[]): string | undefined {
  const norm = (xs: { kind: string; key: string }[]) =>
    xs.map((d) => `${d.kind}:${d.key}`).sort();
  const a = norm(actual);
  const e = norm(expected);
  if (JSON.stringify(a) === JSON.stringify(e)) return undefined;
  return `    drift\n      got  [${a.join(", ")}]\n      want [${e.join(", ")}]`;
}

export function runConformance(
  contract: Contract,
  spanFixtures: SpanFixture[],
  ruleFixtures: RuleFixture[],
  builtins: Record<string, DeriveRule> = BUILTINS,
): Result {
  const failures: Failure[] = [];
  const gaps: Drift[] = [];
  let checks = 0;

  // The contract's own invariants first. A contract that violates them fails
  // downstream in ways that look like SDK bugs, so it is never assumed valid.
  for (const err of validate(contract)) {
    failures.push({ fixture: "contract.json", detail: `    invariant: ${err}` });
  }
  checks++;

  // --- derive builtins ----------------------------------------------------
  for (const fx of ruleFixtures) {
    const builtin = builtins[fx.rule];
    if (!builtin) {
      // Not a failure: a rule named in the contract but not yet implemented is
      // a recorded gap (`sql-table` is PRO-77). Its cases simply cannot run.
      gaps.push({ kind: "unimplemented-rule", key: fx.rule, detail: "no builtin; cases skipped" });
      continue;
    }
    for (const c of fx.cases) {
      checks++;
      const got = builtin(c.in);
      const want = c.out === null ? undefined : c.out;
      if (got !== want) {
        failures.push({
          fixture: `${fx.rule}(${JSON.stringify(c.in)})`,
          detail: `    got ${JSON.stringify(got ?? null)}, want ${JSON.stringify(c.out)}`,
        });
      }
    }
  }

  // --- span transforms ----------------------------------------------------
  const seen: Record<"attributes" | "resource", Set<string>> = {
    attributes: new Set(),
    resource: new Set(),
  };

  for (const fx of spanFixtures) {
    checks++;
    const table = fx.table ?? "attributes";
    // Event keys are audited as attributes: presence is a question about the
    // flat key namespace, and `exception.type` appearing on an event is the only
    // way it ever appears at all.
    const bucket = table === "resource" ? "resource" : "attributes";
    for (const k of Object.keys(fx.attributes)) seen[bucket].add(k);

    const input = { scope: fx.scope, attributes: fx.attributes };
    const applied =
      table === "resource"
        ? applyResource(contract, fx.attributes, builtins)
        : table === "event"
          ? applyEvent(contract, input, builtins)
          : applySpan(contract, input, builtins);

    const problems = [
      diffAttrs("    wire", applied.wire, fx.expect.wire),
      diffAttrs("    identity", applied.identity, fx.expect.identity),
      diffDrift(applied.drift, fx.expect.drift ?? []),
    ].filter((p): p is string => p !== undefined);

    if (problems.length) failures.push({ fixture: fx.name, detail: problems.join("\n") });

    // identity must be a subset of wire — you cannot canonicalize on something
    // that was deleted. Checked per fixture rather than trusted from validate(),
    // because a derive rule could violate it at runtime.
    for (const k of Object.keys(applied.identity)) {
      if (!(k in applied.wire)) {
        failures.push({ fixture: fx.name, detail: `    identity key ${k} is absent from wire` });
      }
    }

    gaps.push(...applied.drift.filter((d) => !isFailure(d)));
  }

  // --- run-level presence -------------------------------------------------
  // Absence is only meaningful across a whole run: db.system.name is absent from
  // a click span and that is not drift, it is a click.
  for (const table of ["attributes", "resource"] as const) {
    checks++;
    for (const d of auditRun(contract, seen[table], table)) {
      if (isFailure(d)) {
        failures.push({ fixture: `run audit (${table})`, detail: `    ${d.kind}: ${d.key} — ${d.detail ?? ""}` });
      } else {
        gaps.push(d);
      }
    }
  }

  return { checks, failures, gaps };
}

export interface Report {
  ok: boolean;
  text: string;
}

/**
 * Format a result for a human.
 *
 * Returns the text rather than printing it. `console` is environment, and this
 * package is loaded by three runtimes — per ADR-0001 it exposes the capability
 * and lets the caller supply the environment. The bare `lib` in this package's
 * tsconfig is what enforces that: it has no `console` to reach for.
 */
export function formatResult(label: string, result: Result): Report {
  const lines: string[] = [];
  for (const g of result.gaps) {
    lines.push(`  gap   ${g.kind}: ${g.key}${g.detail ? ` — ${g.detail}` : ""}`);
  }
  if (result.failures.length) {
    lines.push("", `${label}: FAILED (${result.failures.length})`, "");
    for (const f of result.failures) lines.push(`  ${f.fixture}`, f.detail, "");
    return { ok: false, text: lines.join("\n") };
  }
  lines.push(`${label}: ${result.checks} checks passed`);
  return { ok: true, text: lines.join("\n") };
}
