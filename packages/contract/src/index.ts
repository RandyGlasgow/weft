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
  /**
   * A span's status description — the free-text second argument to
   * `SetStatus(codes.Error, ...)`.
   *
   * Not an attribute, so it has no home in the tables below, but it is the same
   * leak as `exception.message` by the same mechanism: the recover middleware in
   * `fixtures/relay-go` calls `RecordError(err)` *and* `SetStatus(codes.Error,
   * err.Error())`, so redacting only the event still ships the payload. A single
   * field rather than a table because there is exactly one such value on a span
   * and only one defensible policy for it — a per-key table here would be
   * ceremony. `derive` is not accepted: there is nothing to derive it into.
   */
  statusDescription: Extract<Disposition, "keep" | "drop">;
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
 * DOM xpath -> xpath with record identifiers masked out of attribute values.
 *
 * PRO-65's middle path, and the thing that issue calls its most valuable output.
 * The bind: `target_xpath` is the only attribute distinguishing a click on
 * button A from button B, so dropping it makes every interaction root hash
 * identically and PRO-63's gate cannot tell a correct run from a wrong one. But
 * an app whose markup reads `id="order-42"` puts a record identifier straight
 * into canonical identity — simultaneously a leak and the exact failure that
 * makes the gate unpassable, because the id changes every run.
 *
 * So: keep the structure, mask the identifiers. Only the contents of QUOTED
 * attribute values are touched — `//*[@id="order-42"]/div[2]` becomes
 * `//*[@id="order-{id}"]/div[2]`. Positional predicates like `[2]` are left
 * alone because DOM position is structure, not data.
 *
 * Within a quoted value, masking is per hyphen/underscore-separated component
 * against the same `ID_LIKE` set `url-route` uses, so `order-42` masks and
 * `load-dashboard` does not. One predicate for both builtins on purpose: two
 * notions of "looks like an id" would drift apart, and this one is already
 * proved against Go by the shared fixtures.
 *
 * # The stated ceiling
 *
 * An app whose ids are ENTIRELY record identifiers — `id="42"` with no stable
 * name part — masks down to `id="{id}"`, and every such button becomes
 * indistinguishable. That is a real loss of discriminating power and it is the
 * correct outcome: the alternative is a record id in the identity set and a gate
 * that can never go green. PRO-74's cardinality fixture is what measures whether
 * a given app has fallen into this case; it is a detector, not a fix.
 */
export function xpathMask(value: AttrValue): AttrValue | undefined {
  if (typeof value !== "string" || value === "") return undefined;

  let out = "";
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch !== '"' && ch !== "'") {
      out += ch;
      i++;
      continue;
    }
    const end = value.indexOf(ch, i + 1);
    if (end === -1) {
      // Unterminated quote — malformed markup. Mask the remainder rather than
      // emit it raw: the failure mode of guessing here is a leak.
      return out + ch + maskAttrValue(value.slice(i + 1));
    }
    out += ch + maskAttrValue(value.slice(i + 1, end)) + ch;
    i = end + 1;
  }
  return out;
}

/** A uuid, which is one identifier that happens to contain hyphens. */
const UUID_ANYWHERE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Mask the id-shaped components of one quoted attribute value.
 *
 * Uuids are replaced before the split, not after, and that ordering is the whole
 * subtlety: a uuid contains hyphens, so splitting first shreds it into four
 * separately-tested pieces and `user_<uuid>` comes out as
 * `user_9f2c4a1b-{id}-{id}-{id}-{id}` — masked, technically, but mangled and
 * still carrying the first group. Both implementations produced exactly that
 * before the shared fixture caught it.
 */
const maskAttrValue = (value: string): string => {
  const maskToken = (token: string) => (token !== "" && isIdLike(token) ? "{id}" : token);

  let out = "";
  let token = "";
  for (const ch of value.replace(UUID_ANYWHERE, "{id}")) {
    // The separator is structure and is preserved, so `order-42` becomes
    // `order-{id}` rather than `order{id}`.
    if (ch === "-" || ch === "_") {
      out += maskToken(token) + ch;
      token = "";
      continue;
    }
    token += ch;
  }
  return out + maskToken(token);
};

/** One frame, as this builtin renders it: a name, a space, and `basename:line`. */
const frame = (name: string, location: string): string => {
  const slash = location.lastIndexOf("/");
  const short = slash === -1 ? location : location.slice(slash + 1);
  return name === "" ? short : `${name} ${short}`;
};

/**
 * Stack trace -> bounded frame list.
 *
 * PRO-64 decided to keep frames and drop everything around them. Measured on
 * the real `/api/patient` panic, the raw value is 2048 bytes over 15 frames and
 * carries three things that are not "where did this happen": absolute build
 * paths including our own module path, exact dependency versions, and Go's hex
 * frame-argument words. What survives here is the function name and
 * `basename:line`.
 *
 * Bounded in the same sense as `url-route` and PRO-77's `sql-table`: it
 * recognises two frame shapes and **skips every line it does not recognise**,
 * declining outright if that leaves nothing. It does not attempt to be a
 * general stack parser, because the input is arbitrary text from an arbitrary
 * runtime and guessing at it is how the message ends up back on the wire.
 *
 * The shapes:
 *
 *   Go     `pkg/path.Func(0x1, {0x2, 0x3})` on one line, then a TAB-indented
 *          `file.go:123 +0x4f`. Both lines are required — a lone line ending in
 *          `)` is not a frame.
 *   V8     `    at Func (http://host/src/x.ts:12:9)`, or the same without a
 *          function name.
 *
 * The tab requirement and the no-space-in-name guard are load-bearing rather
 * than tidy. A V8 stack's first line is `Error: <message>` — the leak itself —
 * and a message like `TypeError: cannot read x of undefined (reading 'y')` ends
 * in `)` and would otherwise parse as a Go frame. Names have no spaces and V8
 * indents with spaces, so both checks reject it and the message never reaches
 * the output. There is a fixture for exactly that.
 *
 * Deliberately uncapped in frame count: the runtimes already truncate (Go at
 * 2048 bytes), and a second limit here is one more number the Go implementation
 * would have to match for no gain.
 */
export function stackFrames(value: AttrValue): AttrValue | undefined {
  if (typeof value !== "string" || value === "") return undefined;

  const lines = value.split("\n");
  const frames: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // V8: `at NAME (LOCATION)` or `at LOCATION`, always indented.
    const trimmed = line.trim();
    if (trimmed.startsWith("at ")) {
      const rest = trimmed.slice(3);
      const open = rest.lastIndexOf(" (");
      if (open !== -1 && rest.endsWith(")")) {
        frames.push(frame(rest.slice(0, open), rest.slice(open + 2, rest.length - 1)));
      } else {
        frames.push(frame("", rest));
      }
      continue;
    }

    // Go: an unindented call line, then a tab-indented location. Anything that
    // fails any of these checks is not a frame and is skipped, not guessed at.
    if (line === "" || line.startsWith(" ") || line.startsWith("\t")) continue;
    if (!line.endsWith(")")) continue;
    // Last `(`, not the first: method receivers are parenthesised, so
    // `pkg.(*T).M(0x1)` splits at the wrong place otherwise.
    const open = line.lastIndexOf("(");
    if (open === -1) continue;
    const name = line.slice(0, open);
    if (name === "" || name.includes(" ")) continue;
    if (i + 1 >= lines.length || !lines[i + 1].startsWith("\t")) continue;

    let location = lines[i + 1].trim();
    const pc = location.indexOf(" +0x"); // program counter offset, not a location
    if (pc !== -1) location = location.slice(0, pc);
    frames.push(frame(name, location));
    i++; // the location line belongs to this frame
  }

  if (frames.length === 0) return undefined;
  return frames.join("\n");
}

// --- sql-table -------------------------------------------------------------

/** A dollar-quoted string: `$$body$$` or `$tag$body$tag$`. */
const DOLLAR_QUOTE = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/;

/**
 * An unquoted table name, optionally qualified. Up to `database.schema.table` —
 * more dots than that is not a name we recognise.
 */
const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*){0,2}$/;

/** The statements this parse recognises. Anything else declines outright. */
const SQL_OPS = new Set(["select", "insert", "update", "delete"]);

/** Words that prove a statement reaches more than one collection. */
const MULTI_COLLECTION = new Set(["join", "union", "intersect", "except"]);

/**
 * Words that end the table list. Reached one of these before a comma and the
 * FROM clause named exactly one table.
 *
 * `as` is deliberately NOT here: `FROM orders AS o, customers` must decline, and
 * treating `as` as a terminator would accept it and report `orders`.
 */
const CLAUSE_END = new Set([
  "where", "group", "order", "having", "limit", "offset", "fetch",
  "for", "returning", "window", "set", "values", "on", "using", "tablesample",
]);

const isWordChar = (ch: string): boolean =>
  (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") ||
  ch === "_" || ch === "$" || ch === ".";

interface SqlToken {
  /** An identifier word, or one of `(`, `)`, `,`, `;`. */
  text: string;
  /** Came from a double-quoted identifier, so it is verbatim and never a keyword. */
  quoted: boolean;
  /** Parenthesis nesting depth. Both `(` and its `)` read as the depth outside them. */
  depth: number;
}

/**
 * Scan SQL into the few token kinds this parse needs.
 *
 * The safety property lives here rather than in the grammar below: **the
 * contents of a single-quoted literal are discarded and never become a token.**
 * That is what stops `WHERE note = 'x FROM secrets'` from reporting `secrets`,
 * and more importantly stops any literal — which is user data, the thing
 * `db.query.text` is dropped for — from reaching `db.collection.name`, which is
 * kept, identity-bearing, and on the wire.
 *
 * Returns undefined on anything it cannot scan safely.
 */
function tokenizeSql(sql: string): SqlToken[] | undefined {
  const tokens: SqlToken[] = [];
  let depth = 0;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];

    if (ch === "'") {
      // Skip the literal. An unterminated one means we are not reading what we
      // think we are, so the whole statement declines.
      //
      // The doubled-quote escape (`'it''s'`) is deliberately NOT tracked, and
      // that is measured rather than overlooked. Because the contents are
      // DISCARDED rather than tokenized, reading `'a''b'` as two literals
      // consumes exactly the same span of text as reading it as one — the quotes
      // come in pairs, so what is left outside them is identical either way.
      // Checked by differential fuzz against a variant that did track it:
      // 240,000 generated statements, zero disagreements. Tracking it would be a
      // branch no fixture could ever hold down.
      const end = sql.indexOf("'", i + 1);
      if (end === -1) return undefined;
      i = end + 1;
      continue;
    }

    if (ch === '"') {
      const end = sql.indexOf('"', i + 1);
      if (end === -1) return undefined;
      tokens.push({ text: sql.slice(i + 1, end), quoted: true, depth });
      i = end + 1;
      continue;
    }

    if (ch === "(") {
      tokens.push({ text: "(", quoted: false, depth });
      depth++;
      i++;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth--;
      tokens.push({ text: ")", quoted: false, depth });
      i++;
      continue;
    }
    if (ch === "," || ch === ";") {
      tokens.push({ text: ch, quoted: false, depth });
      i++;
      continue;
    }

    if (isWordChar(ch)) {
      let j = i;
      while (j < sql.length && isWordChar(sql[j])) j++;
      tokens.push({ text: sql.slice(i, j), quoted: false, depth });
      i = j;
      continue;
    }

    i++; // whitespace and operators carry nothing this parse needs
  }

  return tokens;
}

/**
 * `db.query.text` -> the one collection the statement reads or writes.
 *
 * PRO-68 decided span identity should distinguish `SELECT accounts` from
 * `SELECT sessions`. otelpgx v0.11.1 does not help: it sets `db.collection.name`
 * only on the `CopyFrom` path, where pgx hands it the table structurally. On the
 * query path it emits the operation word and `db.query.text` and nothing else, so
 * extracting the table is ours to do.
 *
 * # Why declining is the design, not a TODO
 *
 * Semconv v1.40.0 is explicit: *"The collection name SHOULD NOT be extracted from
 * `db.query.text` when the database system supports query text with multiple
 * collections in non-batch operations."* Postgres does. So a parser that handled
 * joins and CTEs would not be a better version of this one — it would be the
 * thing the convention tells you not to build. Bounding the parse to statements
 * that reach exactly one collection is what keeps extracting anything at all
 * defensible. Joins, CTEs, subqueries, set operations and multi-statement text
 * all decline, the attribute is omitted, and the span name stays as it was.
 *
 * # The ceiling, written down
 *
 * Declining on joins means multi-table query spans stay identical in canonical
 * form. The blindness PRO-68 identified persists for exactly the queries that
 * touch more than one table. That is the accepted trade — recorded here so the
 * next person looking at a green golden over a rewritten join finds the reason
 * rather than a surprise.
 *
 * Comments are not stripped, and that is safe rather than overlooked: every way a
 * comment can confuse this parse ends in a decline. `-- JOIN customers` trips the
 * join check, `/* x *\/ SELECT` fails the leading-operation check, and a comment
 * between FROM and its table yields a token that fails `TABLE_NAME`.
 *
 * # Case
 *
 * Returned verbatim. Semconv again: *"It is RECOMMENDED to capture the value as
 * provided by the application without attempting to do any case normalization."*
 * Folding unquoted names to lowercase would match Postgres's own resolution but
 * would misreport every other engine, and determinism does not need it — the same
 * code emits the same statement text on every run.
 */
export function sqlTable(value: AttrValue): AttrValue | undefined {
  if (typeof value !== "string" || value === "") return undefined;

  // A dollar-quoted body can contain anything, including a convincing FROM
  // clause. Rather than scan them, decline the statement.
  if (DOLLAR_QUOTE.test(value)) return undefined;

  const tokens = tokenizeSql(value);
  if (!tokens || tokens.length === 0) return undefined;

  /** Quoted identifiers are verbatim names and are never read as keywords. */
  const word = (t: SqlToken): string => (t.quoted ? "" : t.text.toLowerCase());

  // Multiple statements reach multiple collections. A trailing `;` is fine.
  for (let i = 0; i < tokens.length - 1; i++) {
    if (!tokens[i].quoted && tokens[i].text === ";") return undefined;
  }

  const op = word(tokens[0]);
  if (!SQL_OPS.has(op)) return undefined; // `with` (a CTE) lands here too

  for (let i = 0; i < tokens.length; i++) {
    const w = word(tokens[i]);
    if (MULTI_COLLECTION.has(w)) return undefined;
    // A `select` anywhere but the front is a subquery or an INSERT..SELECT —
    // either way a second collection is in play.
    if (w === "select" && i !== 0) return undefined;
  }

  // Where the table name sits, per statement shape.
  let at = -1;
  if (op === "select" || op === "delete") {
    // Depth 0 only. `SELECT EXTRACT(YEAR FROM created_at) FROM orders` has a
    // FROM inside the parens that is not a table clause at all.
    for (let i = 1; i < tokens.length; i++) {
      if (tokens[i].depth === 0 && word(tokens[i]) === "from") {
        at = i + 1;
        break;
      }
    }
  } else if (op === "insert") {
    if (tokens.length < 2 || word(tokens[1]) !== "into") return undefined;
    at = 2;
  } else {
    at = 1; // update
  }
  if (at === -1 || at >= tokens.length) return undefined;

  const table = tokens[at];
  if (table.text === "") return undefined;
  if (!table.quoted) {
    // Punctuation here means a subquery or a VALUES list, not a name.
    if (!TABLE_NAME.test(table.text)) return undefined;
    const lower = table.text.toLowerCase();
    if (SQL_OPS.has(lower) || CLAUSE_END.has(lower) || lower === "from") return undefined;
  }

  // One more table in the list and the statement reaches two collections. Only
  // depth 0 counts: an INSERT's column list and an IN (...) are full of commas.
  for (let i = at + 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.depth !== 0) continue;
    if (!t.quoted && t.text === ",") return undefined;
    if (!t.quoted && CLAUSE_END.has(word(t))) break;
  }

  return table.text;
}

/**
 * The builtins that exist. A rule named here but absent from this table is
 * reported as `unimplemented-rule` drift and its input is dropped — the safe
 * direction, since every unimplemented derive so far exists because the raw
 * value is a leak.
 */
export const BUILTINS: Record<string, DeriveRule> = {
  "url-route": urlRoute,
  "stack-frames": stackFrames,
  "xpath-mask": xpathMask,
  "sql-table": sqlTable,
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

/**
 * Apply the contract to the attributes of one span **event**.
 *
 * This exists because of the finding that produced PRO-64's rewrite:
 * `exception.type` / `.message` / `.stacktrace` are attributes on an event named
 * `exception`, never attributes on the span. `RecordError` (Go) and
 * `recordException` (JS) both call `AddEvent` under the hood. So the redaction
 * everyone had planned — one contract-driven `SpanProcessor` calling
 * `applySpan` — would have run, found twelve span attributes, reported clean,
 * and shipped 100% of the payload.
 *
 * Events read the **same `attributes` table** rather than getting one of their
 * own. The key namespace is flat in OTel semconv: `exception.message` means the
 * same thing wherever it is written, so classifying it twice would create
 * exactly the second list this package exists to abolish. A separate entry point
 * rather than telling callers to reach for `applySpan` because the call sites
 * should say which one they are redacting, and because if events ever do need
 * their own rules this is the one place that changes.
 *
 * Event *names* are deliberately untouched — default-deny applies to the
 * attributes, not to the existence of the event. An `exception` event whose
 * message was dropped still carries `exception.type` and the derived frames, and
 * that is the point: you learn that something threw, and where.
 */
export const applyEvent = (
  contract: Contract,
  input: SpanInput,
  builtins: Record<string, DeriveRule> = BUILTINS,
): Applied => apply(contract, "attributes", input, builtins);

/**
 * What may reach the wire as a span's status description.
 *
 * Returns `""` when the contract drops it. Empty rather than absent because
 * every runtime models the description as a plain string on the status, with no
 * way to express "unset" separately from "empty".
 */
export const applyStatusDescription = (contract: Contract, description: string): string =>
  contract.statusDescription === "keep" ? description : "";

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

  // There is nothing to derive a status description into, and no third state.
  // Checked rather than assumed because the field is read by the collector
  // generator too, and an unrecognised value there would silently generate no
  // statement at all — a leak that looks like a passing build.
  if (contract.statusDescription !== "keep" && contract.statusDescription !== "drop") {
    errors.push(
      `statusDescription: ${JSON.stringify(contract.statusDescription)} — must be "keep" or "drop"`,
    );
  }

  return errors;
}
