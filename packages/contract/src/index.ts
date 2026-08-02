/**
 * The span contract: one file, three runtimes, no codegen.
 *
 * `contract.json` classifies every attribute this system emits along two
 * independent axes, and the split is the whole point:
 *
 *   disposition — may this reach the wire?     (a privacy question)
 *   identity    — is this part of canonical identity? (a determinism question)
 *
 * They are not the same decision. `pgx.rows_affected` is harmless to ship and
 * fatal as identity, because it encodes database contents and the canonical
 * form would then vary with the seed data. `client.address` is neither. A
 * single enum cannot express that, which is why there are two fields.
 *
 * The two are read by different consumers. Each SDK applies `disposition`
 * before export. Only the harness reads `identity` — canonicalization happens
 * in exactly one place (PRO-74), over spans from every service, so no SDK ever
 * computes a hash. They share a file rather than a code path, and that is
 * precisely the drift this package exists to prevent.
 *
 * Nothing here is registered as a SpanProcessor yet. PRO-73 ships the
 * mechanism; PRO-65 turns it on. Emitted spans are unchanged.
 */

export type Disposition = "keep" | "drop" | "derive";

/**
 * `required` — must appear somewhere in a run; its disappearance is a defect.
 * `optional` — may or may not appear. Teardown markers live here: a healthy
 *              interaction carries none of them, so `required` would fail every
 *              green run.
 * `planned`  — does not exist yet and is expected not to. Reported as a gap,
 *              never a failure; if it turns up, the contract is stale and says so.
 * `derived`  — produced by a derive rule, not by instrumentation. Excluded from
 *              the input audit entirely: demanding that instrumentation emit
 *              `http.route` would be demanding the thing we compute.
 */
export type Status = "required" | "optional" | "planned" | "derived";

export type AttrValue = string | number | boolean;

export interface Rule {
  disposition: Disposition;
  identity: boolean;
  status: Status;
  /** Derive target attribute key. Required when disposition is `derive`. */
  to?: string;
  /** Named builtin that computes the derived value. Required when deriving. */
  rule?: string;
  /** Issue that lands or last moved this entry. */
  issue?: string;
  note?: string;
}

export interface Contract {
  version: number;
  prefix: string;
  resource: Record<string, Rule>;
  attributes: Record<string, Rule>;
  /** Instrumentation scope name -> attribute key -> rule. Narrows the defaults. */
  overrides: Record<string, Record<string, Rule>>;
  /** Keys deliberately left unclassified; never reported as unknown. */
  ignore: string[];
}

// --- derive builtins -------------------------------------------------------
//
// Named builtins, never patterns in the JSON. A regex in the contract would
// have to run under both JS and Go's RE2, which disagree on lookahead and
// backreferences — a pattern that works in one SDK and silently misbehaves in
// the other is exactly the cross-language drift this file exists to stop.

export type DeriveRule = (value: AttrValue) => AttrValue | undefined;

/** Segments confident enough to mask. Anything else is left alone. */
const ID_LIKE: RegExp[] = [
  /^\d+$/, //                                                          42
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // uuid
  /^[0-9a-fA-F]{12,}$/, //                                             long hex / object id
  /^[0-9A-HJKMNP-TV-Z]{26}$/, //                                       ulid
];

const isIdLike = (segment: string): boolean => ID_LIKE.some((p) => p.test(segment));

/**
 * URL or path -> low-cardinality route.
 *
 * `instrumentation-fetch` has no route table; it has a string. `otelhttp`
 * escapes this because Go's ServeMux hands it the pattern, which is why
 * relay-go spans are already named `GET /api/orders`. On the browser side the
 * route has to be recovered, and recovering it wrong is not cosmetic:
 * `http.route` is identity-bearing, so an unmasked `/api/orders/42` puts a
 * record id into canonical identity and the determinism gate can never pass.
 *
 * Bounded on purpose, the same way PRO-77's SQL parse is bounded. It masks
 * segments it recognises and leaves everything else intact rather than
 * guessing — over-masking costs discriminating power, under-masking breaks
 * the gate, and a heuristic that silently does either is worse than one with
 * a stated ceiling.
 */
export function urlRoute(value: AttrValue): AttrValue | undefined {
  if (typeof value !== "string" || value === "") return undefined;

  let path = value;

  // Query and fragment first: always dropped, and dropping them early means
  // neither can be mistaken for a path separator below.
  const cut = path.search(/[?#]/);
  if (cut !== -1) path = path.slice(0, cut);

  // Absolute URL -> path component. Deliberately not `new URL()`: the Go
  // implementation has to match this character for character, and two
  // standard-library URL parsers agreeing on every input is not something to
  // assume.
  const scheme = path.indexOf("://");
  if (scheme !== -1) {
    const slash = path.indexOf("/", scheme + 3);
    path = slash === -1 ? "/" : path.slice(slash);
  }

  if (!path.startsWith("/")) path = "/" + path;

  // Normalise one trailing slash. `/api/orders` and `/api/orders/` are the same
  // route, and letting them hash differently would report a diff that is not one.
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);

  const masked = path.split("/").map((seg) => (seg !== "" && isIdLike(seg) ? "{id}" : seg));
  return masked.join("/") || "/";
}

/**
 * The builtins that exist. A rule named here but absent from this table is
 * reported as `unimplemented-rule` drift and its input is dropped — the safe
 * direction, since every unimplemented derive so far exists because the raw
 * value is a leak.
 *
 * `sql-table` is deliberately absent: it is PRO-77, and `db.query.text` is
 * dropped until it lands.
 */
export const BUILTINS: Record<string, DeriveRule> = {
  "url-route": urlRoute,
};

// --- drift -----------------------------------------------------------------

export type DriftKind =
  /** Present on a span, classified nowhere. Dropped, per default-deny. */
  | "unknown"
  /** `derive` names a builtin that does not exist. Input dropped. */
  | "unimplemented-rule"
  /** The builtin ran and declined this value. Input dropped. */
  | "derive-declined"
  /** `required` and never seen across the whole run. */
  | "required-absent"
  /** `planned` and it turned up. The contract is stale. */
  | "planned-present";

export interface Drift {
  kind: DriftKind;
  key: string;
  scope?: string;
  detail?: string;
}

/** Only these fail a build. A gap that is known and recorded is not a failure. */
const FAILING: ReadonlySet<DriftKind> = new Set<DriftKind>([
  "unknown",
  "required-absent",
  "planned-present",
]);

export const isFailure = (d: Drift): boolean => FAILING.has(d.kind);

// --- applying the contract -------------------------------------------------

export interface SpanInput {
  /** Instrumentation scope name, e.g. `@weft/browser`. Selects overrides. */
  scope?: string;
  attributes: Record<string, AttrValue>;
}

export interface Applied {
  /** What may leave the process. */
  wire: Record<string, AttrValue>;
  /** The subset of `wire` that is identity-bearing. Consumed only by the harness. */
  identity: Record<string, AttrValue>;
  drift: Drift[];
}

/** The rule for one key, with any scope override applied. */
export function ruleFor(
  contract: Contract,
  table: "attributes" | "resource",
  key: string,
  scope?: string,
): Rule | undefined {
  if (table === "attributes" && scope) {
    const override = contract.overrides?.[scope]?.[key];
    if (override) return override;
  }
  return contract[table][key];
}

function apply(
  contract: Contract,
  table: "attributes" | "resource",
  input: SpanInput,
  builtins: Record<string, DeriveRule>,
): Applied {
  const wire: Record<string, AttrValue> = {};
  const identity: Record<string, AttrValue> = {};
  const drift: Drift[] = [];
  const ignore = new Set(contract.ignore ?? []);

  const emit = (key: string, value: AttrValue, rule: Rule) => {
    wire[key] = value;
    if (rule.identity) identity[key] = value;
  };

  for (const [key, value] of Object.entries(input.attributes)) {
    if (ignore.has(key)) continue;

    const rule = ruleFor(contract, table, key, input.scope);
    if (!rule) {
      drift.push({ kind: "unknown", key, scope: input.scope });
      continue; // default-deny
    }

    switch (rule.disposition) {
      case "drop":
        break;

      case "keep":
        emit(key, value, rule);
        break;

      case "derive": {
        const builtin = rule.rule ? builtins[rule.rule] : undefined;
        if (!builtin) {
          drift.push({
            kind: "unimplemented-rule",
            key,
            scope: input.scope,
            detail: `no builtin named "${rule.rule}"${rule.issue ? ` (${rule.issue})` : ""}`,
          });
          break; // input dropped — the safe direction
        }
        const derived = builtin(value);
        if (derived === undefined) {
          drift.push({ kind: "derive-declined", key, scope: input.scope });
          break;
        }
        const target = rule.to!;
        // The derived value's own classification decides whether it is
        // identity-bearing — not the rule that produced it. `url.full` is not
        // identity; the `http.route` computed from it is.
        const targetRule = ruleFor(contract, table, target, input.scope);
        if (!targetRule) {
          drift.push({
            kind: "unknown",
            key: target,
            scope: input.scope,
            detail: `derive target of ${key} is unclassified`,
          });
          break;
        }
        emit(target, derived, targetRule);
        break;
      }
    }
  }

  return { wire, identity, drift };
}

/** Apply the contract to one span's attributes. */
export const applySpan = (
  contract: Contract,
  input: SpanInput,
  builtins: Record<string, DeriveRule> = BUILTINS,
): Applied => apply(contract, "attributes", input, builtins);

/** Apply the contract to a resource's attributes. Scope overrides do not apply. */
export const applyResource = (
  contract: Contract,
  attributes: Record<string, AttrValue>,
  builtins: Record<string, DeriveRule> = BUILTINS,
): Applied => apply(contract, "resource", { attributes }, builtins);

// --- run-level audit -------------------------------------------------------

/**
 * Presence can only be judged across a whole run, never from one span.
 * `db.system.name` is absent from a browser click span and that is not drift —
 * it is a click. So `required`/`planned` are checked against the union of every
 * input key a run observed.
 *
 * `derived` keys are excluded: they are outputs, and requiring instrumentation
 * to emit them would be requiring the thing we compute.
 */
export function auditRun(
  contract: Contract,
  seen: Iterable<string>,
  table: "attributes" | "resource" = "attributes",
): Drift[] {
  const seenSet = new Set(seen);
  const drift: Drift[] = [];

  for (const [key, rule] of Object.entries(contract[table])) {
    if (rule.status === "derived" || rule.status === "optional") continue;
    if (rule.status === "required" && !seenSet.has(key)) {
      drift.push({
        kind: "required-absent",
        key,
        detail: "declared required and never observed",
      });
    }
    if (rule.status === "planned" && seenSet.has(key)) {
      drift.push({
        kind: "planned-present",
        key,
        detail: `now emitted — flip status to "required"${rule.issue ? ` (${rule.issue})` : ""}`,
      });
    }
  }
  return drift;
}

// --- self-validation -------------------------------------------------------

/**
 * Structural invariants. Checked by every runner rather than trusted, because
 * a contract that violates them fails in ways that look like SDK bugs.
 */
export function validate(contract: Contract): string[] {
  const errors: string[] = [];

  const check = (table: "attributes" | "resource", key: string, rule: Rule, where: string) => {
    // The load-bearing one: you cannot canonicalize on something you deleted.
    if (rule.identity && rule.disposition === "drop") {
      errors.push(`${where}${key}: identity:true with disposition "drop" — nothing downstream can ever see it`);
    }
    if (rule.disposition === "derive") {
      if (!rule.to) errors.push(`${where}${key}: derive without "to"`);
      if (!rule.rule) errors.push(`${where}${key}: derive without "rule"`);
      const target = rule.to ? contract[table][rule.to] : undefined;
      if (rule.to && !target) {
        errors.push(`${where}${key}: derive target "${rule.to}" is not classified`);
      }
      // A derive target is an output, so it never appears as an input key and
      // the run audit is structurally blind to it — `required` or `planned`
      // there would be a status nothing can ever check. Caught here instead.
      if (target && target.status !== "derived") {
        errors.push(
          `${where}${key}: derive target "${rule.to}" has status "${target.status}" — must be "derived"`,
        );
      }
      // The raw input is dropped, so it cannot itself be identity-bearing —
      // the flag belongs on the target. `db.query.text` is why the target has
      // to be authoritative rather than the two agreeing: raw SQL is never
      // identity, and the table name derived from it always is. `url.full` and
      // `url.path` are why there can only be one owner: two sources, one target.
      if (rule.identity) {
        errors.push(
          `${where}${key}: derive input cannot be identity — put it on the target ("${rule.to}")`,
        );
      }
    }
    if (rule.disposition !== "derive" && (rule.to || rule.rule)) {
      errors.push(`${where}${key}: "to"/"rule" are meaningless without disposition "derive"`);
    }
  };

  for (const table of ["attributes", "resource"] as const) {
    for (const [key, rule] of Object.entries(contract[table])) check(table, key, rule, `${table}.`);
  }
  for (const [scope, rules] of Object.entries(contract.overrides ?? {})) {
    for (const [key, rule] of Object.entries(rules)) check("attributes", key, rule, `overrides[${scope}].`);
  }

  return errors;
}
