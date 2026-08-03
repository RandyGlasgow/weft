package instrumentation

// The span contract, Go side. A second, genuinely independent implementation
// of the same rules — not a translation and not generated. Two implementations
// are what make the shared fixtures worth running: TypeScript and Go disagree
// about URL parsing, regex dialects and map ordering, and each disagreement is
// somewhere the two SDKs could silently canonicalize differently.
//
// The contract itself is `packages/contract/contract.json`. This package embeds
// a copy because //go:embed cannot reach outside its own module; TestContractCopyMatchesSource
// fails the build if the two ever diverge, so the copy cannot rot silently.
//
// Nothing here is registered as a SpanProcessor. PRO-73 ships the mechanism;
// PRO-65 turns it on.

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"
)

//go:embed contract.json
var contractJSON []byte

type Disposition string

const (
	Keep   Disposition = "keep"
	Drop   Disposition = "drop"
	Derive Disposition = "derive"
)

type Status string

const (
	// Required means it must appear somewhere in a run; disappearing is a defect.
	Required Status = "required"
	// Optional may or may not appear. The teardown markers live here: a healthy
	// interaction carries none of them, so Required would fail every green run.
	Optional Status = "optional"
	// Planned does not exist yet and is expected not to. Reported, never fatal.
	Planned Status = "planned"
	// Derived is produced by a derive rule rather than by instrumentation, and
	// is excluded from the input audit entirely.
	Derived Status = "derived"
)

type Rule struct {
	Disposition Disposition `json:"disposition"`
	Identity    bool        `json:"identity"`
	Status      Status      `json:"status"`
	To          string      `json:"to,omitempty"`
	Rule        string      `json:"rule,omitempty"`
	Issue       string      `json:"issue,omitempty"`
	Note        string      `json:"note,omitempty"`
}

type Contract struct {
	Version int    `json:"version"`
	Prefix  string `json:"prefix"`
	// StatusDescription governs the free-text second argument to
	// SetStatus(codes.Error, ...). Not an attribute, so it has no home in the
	// tables below, but it is the same leak as exception.message by the same
	// mechanism: recoverAndRecord calls RecordError(err) *and*
	// SetStatus(codes.Error, err.Error()), so redacting only the event still
	// ships the payload. Only "keep" or "drop" — there is nothing to derive it
	// into.
	StatusDescription Disposition                `json:"statusDescription"`
	Resource          map[string]Rule            `json:"resource"`
	Attributes        map[string]Rule            `json:"attributes"`
	Overrides         map[string]map[string]Rule `json:"overrides"`
	Ignore            []string                   `json:"ignore"`
}

// Load parses the embedded contract.
func Load() (*Contract, error) {
	var c Contract
	if err := json.Unmarshal(contractJSON, &c); err != nil {
		return nil, fmt.Errorf("parsing embedded contract.json: %w", err)
	}
	return &c, nil
}

// --- derive builtins -------------------------------------------------------
//
// Named builtins, never patterns in the JSON. Go's regexp is RE2 and rejects
// the lookahead and backreferences JavaScript allows, so a pattern authored in
// the contract would compile in one SDK and fail — or worse, quietly mean
// something else — in the other.

// DeriveRule returns the derived value, or ok=false to decline. Declining drops
// the input, which is the safe direction: every derive that exists does so
// because the raw value is a leak.
type DeriveRule func(value any) (any, bool)

var idLike = []*regexp.Regexp{
	regexp.MustCompile(`^\d+$`), // 42
	regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`), // uuid
	regexp.MustCompile(`^[0-9a-fA-F]{12,}$`),                                                 // long hex / object id
	regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{26}$`),                                           // ulid
}

func isIDLike(segment string) bool {
	for _, p := range idLike {
		if p.MatchString(segment) {
			return true
		}
	}
	return false
}

// URLRoute turns a URL or path into a low-cardinality route.
//
// Bounded on purpose, exactly like PRO-77's SQL parse: it masks segments it
// recognises and leaves everything else alone rather than guessing. http.route
// is identity-bearing, so an unmasked /api/orders/42 puts a record id into
// canonical identity and the determinism gate can never pass.
//
// Deliberately not net/url.Parse. This has to agree with the TypeScript
// implementation character for character, and two standard-library URL parsers
// agreeing on every input is not something to assume.
func URLRoute(value any) (any, bool) {
	s, ok := value.(string)
	if !ok || s == "" {
		return nil, false
	}
	path := s

	// Query and fragment first: always dropped, and dropping them early means
	// neither can be mistaken for a path separator below.
	if i := strings.IndexAny(path, "?#"); i != -1 {
		path = path[:i]
	}

	// Absolute URL -> path component.
	if i := strings.Index(path, "://"); i != -1 {
		if j := strings.Index(path[i+3:], "/"); j != -1 {
			path = path[i+3+j:]
		} else {
			path = "/"
		}
	}

	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	// Normalise one trailing slash: /api/orders and /api/orders/ are the same
	// route, and letting them hash differently reports a diff that is not one.
	if len(path) > 1 && strings.HasSuffix(path, "/") {
		path = path[:len(path)-1]
	}

	segs := strings.Split(path, "/")
	for i, seg := range segs {
		if seg != "" && isIDLike(seg) {
			segs[i] = "{id}"
		}
	}
	out := strings.Join(segs, "/")
	if out == "" {
		out = "/"
	}
	return out, true
}

// XPathMask masks record identifiers out of a DOM xpath's attribute values.
//
// PRO-65's middle path. target_xpath is the only attribute distinguishing a
// click on button A from button B, so dropping it makes every interaction root
// hash identically and PRO-63's gate cannot tell a correct run from a wrong one.
// But an app whose markup reads id="order-42" puts a record identifier straight
// into canonical identity — simultaneously a leak and the exact failure that
// makes the gate unpassable, since the id changes every run.
//
// So: keep the structure, mask the identifiers. Only the contents of QUOTED
// attribute values are touched — //*[@id="order-42"]/div[2] becomes
// //*[@id="order-{id}"]/div[2]. Positional predicates like [2] are left alone
// because DOM position is structure, not data.
//
// Within a quoted value, masking is per hyphen/underscore-separated component
// against the same idLike set URLRoute uses, so order-42 masks and
// load-dashboard does not. One predicate for both builtins on purpose.
//
// Stated ceiling: an app whose ids are ENTIRELY record identifiers — id="42"
// with no stable name part — masks to id="{id}" and every such button becomes
// indistinguishable. That is a real loss of discriminating power and the correct
// outcome; the alternative is a record id in the identity set and a gate that can
// never go green. PRO-74's cardinality fixture detects it, it does not fix it.
func XPathMask(value any) (any, bool) {
	s, ok := value.(string)
	if !ok || s == "" {
		return nil, false
	}

	var out strings.Builder
	for i := 0; i < len(s); {
		ch := s[i]
		if ch != '"' && ch != '\'' {
			out.WriteByte(ch)
			i++
			continue
		}
		end := strings.IndexByte(s[i+1:], ch)
		if end == -1 {
			// Unterminated quote — malformed markup. Mask the remainder rather
			// than emit it raw: the failure mode of guessing here is a leak.
			out.WriteByte(ch)
			out.WriteString(maskAttrValue(s[i+1:]))
			return out.String(), true
		}
		out.WriteByte(ch)
		out.WriteString(maskAttrValue(s[i+1 : i+1+end]))
		out.WriteByte(ch)
		i = i + 1 + end + 1
	}
	return out.String(), true
}

// uuidAnywhere matches a uuid, which is one identifier that happens to contain
// hyphens.
var uuidAnywhere = regexp.MustCompile(`(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`)

// maskAttrValue masks the id-shaped components of one quoted attribute value.
//
// Uuids are replaced before the split, not after, and that ordering is the whole
// subtlety: a uuid contains hyphens, so splitting first shreds it into four
// separately-tested pieces and user_<uuid> comes out as
// user_9f2c4a1b-{id}-{id}-{id}-{id} — masked, technically, but mangled and still
// carrying the first group. Both implementations produced exactly that before
// the shared fixture caught it.
func maskAttrValue(value string) string {
	maskToken := func(token string) string {
		if token != "" && isIDLike(token) {
			return "{id}"
		}
		return token
	}

	var out strings.Builder
	var token strings.Builder
	for _, ch := range uuidAnywhere.ReplaceAllString(value, "{id}") {
		// The separator is structure and is preserved, so order-42 becomes
		// order-{id} rather than order{id}.
		if ch == '-' || ch == '_' {
			out.WriteString(maskToken(token.String()))
			out.WriteRune(ch)
			token.Reset()
			continue
		}
		token.WriteRune(ch)
	}
	out.WriteString(maskToken(token.String()))
	return out.String()
}

// frame renders one frame the way this builtin does: a name, a space, and
// basename:line.
func frame(name, location string) string {
	if i := strings.LastIndex(location, "/"); i != -1 {
		location = location[i+1:]
	}
	if name == "" {
		return location
	}
	return name + " " + location
}

// StackFrames turns a stack trace into a bounded frame list.
//
// PRO-64 decided to keep frames and drop everything around them. Measured on the
// real /api/patient panic, the raw value is 2048 bytes over 15 frames and carries
// three things that are not "where did this happen": absolute build paths
// including our own module path, exact dependency versions, and Go's hex
// frame-argument words. What survives is the function name and basename:line.
//
// Bounded in the same sense as URLRoute and PRO-77's sql-table: it recognises two
// frame shapes and skips every line it does not recognise, declining outright if
// that leaves nothing. It is not a general stack parser — the input is arbitrary
// text from an arbitrary runtime, and guessing at it is how the message ends up
// back on the wire.
//
//	Go  `pkg/path.Func(0x1, {0x2, 0x3})`, then a TAB-indented `file.go:123 +0x4f`.
//	    Both lines required; a lone line ending in `)` is not a frame.
//	V8  `    at Func (http://host/src/x.ts:12:9)`, or the same with no name.
//
// The tab requirement and the no-space-in-name guard are load-bearing rather than
// tidy. A V8 stack's first line is `Error: <message>` — the leak itself — and a
// message like `TypeError: cannot read x of undefined (reading 'y')` ends in `)`
// and would otherwise parse as a Go frame. Names have no spaces and V8 indents
// with spaces, so both checks reject it. There is a shared fixture for exactly
// that case.
func StackFrames(value any) (any, bool) {
	s, ok := value.(string)
	if !ok || s == "" {
		return nil, false
	}

	lines := strings.Split(s, "\n")
	var frames []string

	for i := 0; i < len(lines); i++ {
		line := lines[i]

		// V8: `at NAME (LOCATION)` or `at LOCATION`, always indented.
		if trimmed := strings.TrimSpace(line); strings.HasPrefix(trimmed, "at ") {
			rest := trimmed[3:]
			open := strings.LastIndex(rest, " (")
			if open != -1 && strings.HasSuffix(rest, ")") {
				frames = append(frames, frame(rest[:open], rest[open+2:len(rest)-1]))
			} else {
				frames = append(frames, frame("", rest))
			}
			continue
		}

		// Go: an unindented call line, then a tab-indented location. Anything
		// failing any of these checks is not a frame and is skipped, not guessed at.
		if line == "" || strings.HasPrefix(line, " ") || strings.HasPrefix(line, "\t") {
			continue
		}
		if !strings.HasSuffix(line, ")") {
			continue
		}
		// Last `(`, not the first: method receivers are parenthesised, so
		// pkg.(*T).M(0x1) splits at the wrong place otherwise.
		open := strings.LastIndex(line, "(")
		if open == -1 {
			continue
		}
		name := line[:open]
		if name == "" || strings.Contains(name, " ") {
			continue
		}
		if i+1 >= len(lines) || !strings.HasPrefix(lines[i+1], "\t") {
			continue
		}

		location := strings.TrimSpace(lines[i+1])
		if pc := strings.Index(location, " +0x"); pc != -1 { // program counter offset
			location = location[:pc]
		}
		frames = append(frames, frame(name, location))
		i++ // the location line belongs to this frame
	}

	if len(frames) == 0 {
		return nil, false
	}
	return strings.Join(frames, "\n"), true
}

// --- sql-table -------------------------------------------------------------

// dollarQuote matches a dollar-quoted string opener: $$body$$ or $tag$body$tag$.
var dollarQuote = regexp.MustCompile(`\$([A-Za-z_][A-Za-z0-9_]*)?\$`)

// tableName matches an unquoted table name, optionally qualified up to
// database.schema.table. More dots than that is not a name we recognise.
var tableName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*){0,2}$`)

// sqlOps are the statements this parse recognises. Anything else declines.
var sqlOps = map[string]bool{"select": true, "insert": true, "update": true, "delete": true}

// multiCollection are words proving a statement reaches more than one collection.
var multiCollection = map[string]bool{"join": true, "union": true, "intersect": true, "except": true}

// clauseEnd are words that end the table list. Reaching one before a comma means
// the FROM clause named exactly one table.
//
// "as" is deliberately absent: `FROM orders AS o, customers` must decline, and
// treating "as" as a terminator would accept it and report orders.
var clauseEnd = map[string]bool{
	"where": true, "group": true, "order": true, "having": true, "limit": true,
	"offset": true, "fetch": true, "for": true, "returning": true, "window": true,
	"set": true, "values": true, "on": true, "using": true, "tablesample": true,
}

func isWordChar(ch byte) bool {
	return ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' ||
		ch == '_' || ch == '$' || ch == '.'
}

// sqlToken is an identifier word, or one of ( ) , ;
type sqlToken struct {
	text string
	// quoted marks a double-quoted identifier: verbatim, and never a keyword.
	quoted bool
	// depth is parenthesis nesting. A ( and its ) both read as the depth outside.
	depth int
}

// tokenizeSQL scans SQL into the few token kinds this parse needs, or returns
// ok=false on anything it cannot scan safely.
//
// The safety property lives here rather than in the grammar: the contents of a
// single-quoted literal are discarded and never become a token. That is what
// stops `WHERE note = 'x FROM secrets'` reporting secrets, and more importantly
// stops any literal — which is user data, the thing db.query.text is dropped for
// — from reaching db.collection.name, which is kept, identity-bearing and on the
// wire.
func tokenizeSQL(sql string) ([]sqlToken, bool) {
	var tokens []sqlToken
	depth := 0

	for i := 0; i < len(sql); {
		ch := sql[i]

		switch {
		case ch == '\'':
			// Skip the literal. An unterminated one means we are not reading what
			// we think we are, so the whole statement declines.
			//
			// The doubled-quote escape ('it''s') is deliberately NOT tracked, and
			// that is measured rather than overlooked. Because the contents are
			// DISCARDED rather than tokenized, reading 'a''b' as two literals
			// consumes exactly the same span of text as reading it as one — the
			// quotes come in pairs, so what is left outside them is identical
			// either way. Checked by differential fuzz against a variant that did
			// track it: 240,000 generated statements, zero disagreements.
			end := strings.IndexByte(sql[i+1:], '\'')
			if end == -1 {
				return nil, false
			}
			i += end + 2

		case ch == '"':
			end := strings.IndexByte(sql[i+1:], '"')
			if end == -1 {
				return nil, false
			}
			end += i + 1
			tokens = append(tokens, sqlToken{text: sql[i+1 : end], quoted: true, depth: depth})
			i = end + 1

		case ch == '(':
			tokens = append(tokens, sqlToken{text: "(", depth: depth})
			depth++
			i++

		case ch == ')':
			if depth > 0 {
				depth--
			}
			tokens = append(tokens, sqlToken{text: ")", depth: depth})
			i++

		case ch == ',' || ch == ';':
			tokens = append(tokens, sqlToken{text: string(ch), depth: depth})
			i++

		case isWordChar(ch):
			j := i
			for j < len(sql) && isWordChar(sql[j]) {
				j++
			}
			tokens = append(tokens, sqlToken{text: sql[i:j], depth: depth})
			i = j

		default:
			i++ // whitespace and operators carry nothing this parse needs
		}
	}

	return tokens, true
}

// SQLTable derives the one collection a statement reads or writes from
// db.query.text.
//
// PRO-68 decided span identity should distinguish `SELECT accounts` from
// `SELECT sessions`. otelpgx v0.11.1 does not help: it sets db.collection.name
// only on the CopyFrom path, where pgx hands it the table structurally. On the
// query path it emits the operation word and db.query.text and nothing else, so
// extracting the table is ours to do.
//
// # Why declining is the design, not a TODO
//
// Semconv v1.40.0 is explicit: "The collection name SHOULD NOT be extracted from
// db.query.text when the database system supports query text with multiple
// collections in non-batch operations." Postgres does. So a parser handling joins
// and CTEs would not be a better version of this one — it would be the thing the
// convention tells you not to build. Bounding the parse to statements reaching
// exactly one collection is what keeps extracting anything at all defensible.
// Joins, CTEs, subqueries, set operations and multi-statement text all decline,
// the attribute is omitted, and the span name stays as it was.
//
// # The ceiling, written down
//
// Declining on joins means multi-table query spans stay identical in canonical
// form. The blindness PRO-68 identified persists for exactly the queries touching
// more than one table. That is the accepted trade, recorded so the next person
// looking at a green golden over a rewritten join finds the reason rather than a
// surprise.
//
// Comments are not stripped, and that is safe rather than overlooked: every way a
// comment can confuse this parse ends in a decline.
//
// # Case
//
// Returned verbatim. Semconv again: "It is RECOMMENDED to capture the value as
// provided by the application without attempting to do any case normalization."
// Folding unquoted names to lowercase would match Postgres's own resolution but
// misreport every other engine, and determinism does not need it — the same code
// emits the same statement text on every run.
func SQLTable(value any) (any, bool) {
	s, ok := value.(string)
	if !ok || s == "" {
		return nil, false
	}

	// A dollar-quoted body can contain anything, including a convincing FROM
	// clause. Rather than scan them, decline the statement.
	if dollarQuote.MatchString(s) {
		return nil, false
	}

	tokens, ok := tokenizeSQL(s)
	if !ok || len(tokens) == 0 {
		return nil, false
	}

	// word reads a token as a keyword. Quoted identifiers are verbatim names and
	// are never keywords.
	word := func(t sqlToken) string {
		if t.quoted {
			return ""
		}
		return strings.ToLower(t.text)
	}

	// Multiple statements reach multiple collections. A trailing ; is fine.
	for i := 0; i < len(tokens)-1; i++ {
		if !tokens[i].quoted && tokens[i].text == ";" {
			return nil, false
		}
	}

	op := word(tokens[0])
	if !sqlOps[op] {
		return nil, false // `with` (a CTE) lands here too
	}

	for i, t := range tokens {
		w := word(t)
		if multiCollection[w] {
			return nil, false
		}
		// A select anywhere but the front is a subquery or an INSERT..SELECT —
		// either way a second collection is in play.
		if w == "select" && i != 0 {
			return nil, false
		}
	}

	// Where the table name sits, per statement shape.
	at := -1
	switch op {
	case "select", "delete":
		// Depth 0 only. `SELECT EXTRACT(YEAR FROM created_at) FROM orders` has a
		// FROM inside the parens that is not a table clause at all.
		for i := 1; i < len(tokens); i++ {
			if tokens[i].depth == 0 && word(tokens[i]) == "from" {
				at = i + 1
				break
			}
		}
	case "insert":
		if len(tokens) < 2 || word(tokens[1]) != "into" {
			return nil, false
		}
		at = 2
	default: // update
		at = 1
	}
	if at == -1 || at >= len(tokens) {
		return nil, false
	}

	table := tokens[at]
	if table.text == "" {
		return nil, false
	}
	if !table.quoted {
		// Punctuation here means a subquery or a VALUES list, not a name.
		if !tableName.MatchString(table.text) {
			return nil, false
		}
		lower := strings.ToLower(table.text)
		if sqlOps[lower] || clauseEnd[lower] || lower == "from" {
			return nil, false
		}
	}

	// One more table in the list and the statement reaches two collections. Only
	// depth 0 counts: an INSERT's column list and an IN (...) are full of commas.
	for i := at + 1; i < len(tokens); i++ {
		t := tokens[i]
		if t.depth != 0 {
			continue
		}
		if !t.quoted && t.text == "," {
			return nil, false
		}
		if !t.quoted && clauseEnd[word(t)] {
			break
		}
	}

	return table.text, true
}

// Builtins are the derive rules that exist. A rule named in the contract but
// absent here is reported as unimplemented-rule drift and its input is dropped.
var Builtins = map[string]DeriveRule{
	"url-route":    URLRoute,
	"stack-frames": StackFrames,
	"xpath-mask":   XPathMask,
	"sql-table":    SQLTable,
}

// --- drift -----------------------------------------------------------------

const (
	DriftUnknown           = "unknown"
	DriftUnimplementedRule = "unimplemented-rule"
	DriftDeriveDeclined    = "derive-declined"
	DriftRequiredAbsent    = "required-absent"
	DriftPlannedPresent    = "planned-present"
)

type Drift struct {
	Kind   string
	Key    string
	Scope  string
	Detail string
}

// IsFailure reports whether drift should fail a build. A gap that is known and
// recorded is not a failure.
func IsFailure(d Drift) bool {
	switch d.Kind {
	case DriftUnknown, DriftRequiredAbsent, DriftPlannedPresent:
		return true
	}
	return false
}

// --- applying the contract -------------------------------------------------

type Applied struct {
	// Wire is what may leave the process.
	Wire map[string]any
	// Identity is the subset of Wire that is identity-bearing. Consumed only by
	// the harness — no SDK ever computes a hash.
	Identity map[string]any
	Drift    []Drift
}

func (c *Contract) table(name string) map[string]Rule {
	if name == "resource" {
		return c.Resource
	}
	return c.Attributes
}

// RuleFor returns the rule for a key with any scope override applied.
func (c *Contract) RuleFor(table, key, scope string) (Rule, bool) {
	if table == "attributes" && scope != "" {
		if byScope, ok := c.Overrides[scope]; ok {
			if r, ok := byScope[key]; ok {
				return r, true
			}
		}
	}
	r, ok := c.table(table)[key]
	return r, ok
}

func (c *Contract) apply(table string, scope string, attrs map[string]any, builtins map[string]DeriveRule) Applied {
	out := Applied{Wire: map[string]any{}, Identity: map[string]any{}}

	ignore := map[string]bool{}
	for _, k := range c.Ignore {
		ignore[k] = true
	}

	emit := func(key string, value any, rule Rule) {
		out.Wire[key] = value
		if rule.Identity {
			out.Identity[key] = value
		}
	}

	// Sorted so drift ordering is deterministic. Go map iteration is randomised,
	// and a test that compares drift order would otherwise flake — in the one
	// package whose entire purpose is catching non-determinism.
	keys := make([]string, 0, len(attrs))
	for k := range attrs {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	for _, key := range keys {
		if ignore[key] {
			continue
		}
		value := attrs[key]

		rule, ok := c.RuleFor(table, key, scope)
		if !ok {
			out.Drift = append(out.Drift, Drift{Kind: DriftUnknown, Key: key, Scope: scope})
			continue // default-deny
		}

		switch rule.Disposition {
		case Drop:
			// nothing

		case Keep:
			emit(key, value, rule)

		case Derive:
			builtin, ok := builtins[rule.Rule]
			if !ok {
				detail := fmt.Sprintf("no builtin named %q", rule.Rule)
				if rule.Issue != "" {
					detail += " (" + rule.Issue + ")"
				}
				out.Drift = append(out.Drift, Drift{
					Kind: DriftUnimplementedRule, Key: key, Scope: scope, Detail: detail,
				})
				break // input dropped — the safe direction
			}
			derived, ok := builtin(value)
			if !ok {
				out.Drift = append(out.Drift, Drift{Kind: DriftDeriveDeclined, Key: key, Scope: scope})
				break
			}
			// The derived value's own classification decides whether it is
			// identity-bearing, not the rule that produced it: url.full is not
			// identity, the http.route computed from it is.
			targetRule, ok := c.RuleFor(table, rule.To, scope)
			if !ok {
				out.Drift = append(out.Drift, Drift{
					Kind: DriftUnknown, Key: rule.To, Scope: scope,
					Detail: "derive target of " + key + " is unclassified",
				})
				break
			}
			emit(rule.To, derived, targetRule)
		}
	}

	return out
}

// ApplySpan applies the contract to one span's attributes.
func (c *Contract) ApplySpan(scope string, attrs map[string]any) Applied {
	return c.apply("attributes", scope, attrs, Builtins)
}

// ApplyResource applies the contract to a resource's attributes. Scope
// overrides do not apply — a resource has no instrumentation scope.
func (c *Contract) ApplyResource(attrs map[string]any) Applied {
	return c.apply("resource", "", attrs, Builtins)
}

// ApplyEvent applies the contract to the attributes of one span EVENT.
//
// This exists because of the finding that rewrote PRO-64: exception.type,
// exception.message and exception.stacktrace are attributes on an event named
// "exception", never attributes on the span — RecordError calls AddEvent under
// the hood. The redaction everyone had planned, one contract-driven SpanProcessor
// calling ApplySpan, would have run, found twelve span attributes, reported clean,
// and shipped 100% of the payload.
//
// Events read the same Attributes table rather than one of their own. The key
// namespace is flat in OTel semconv — exception.message means the same thing
// wherever it is written — so classifying it twice would create exactly the
// second list this package exists to abolish. It is a distinct entry point so
// call sites say which one they are redacting, and so that if events ever do
// need their own rules, this is the one place that changes.
//
// Event names are deliberately untouched: default-deny applies to the attributes,
// not to the existence of the event. An exception event whose message was dropped
// still carries exception.type and the derived frames, which is the point.
func (c *Contract) ApplyEvent(scope string, attrs map[string]any) Applied {
	return c.apply("attributes", scope, attrs, Builtins)
}

// ApplyStatusDescription returns what may reach the wire as a span's status
// description. Empty rather than absent because every runtime models the
// description as a plain string, with no way to express "unset" separately.
func (c *Contract) ApplyStatusDescription(description string) string {
	if c.StatusDescription == Keep {
		return description
	}
	return ""
}

// --- run-level audit -------------------------------------------------------

// AuditRun checks presence across a whole run. Presence is never judgeable from
// one span: db.system.name is absent from a browser click span and that is not
// drift, it is a click.
func (c *Contract) AuditRun(seen []string, table string) []Drift {
	seenSet := map[string]bool{}
	for _, k := range seen {
		seenSet[k] = true
	}

	keys := make([]string, 0, len(c.table(table)))
	for k := range c.table(table) {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var drift []Drift
	for _, key := range keys {
		rule := c.table(table)[key]
		switch rule.Status {
		case Required:
			if !seenSet[key] {
				drift = append(drift, Drift{
					Kind: DriftRequiredAbsent, Key: key,
					Detail: "declared required and never observed",
				})
			}
		case Planned:
			if seenSet[key] {
				detail := `now emitted — flip status to "required"`
				if rule.Issue != "" {
					detail += " (" + rule.Issue + ")"
				}
				drift = append(drift, Drift{Kind: DriftPlannedPresent, Key: key, Detail: detail})
			}
		}
	}
	return drift
}

// --- self-validation -------------------------------------------------------

// Validate checks the contract's structural invariants. A contract that
// violates them fails downstream in ways that look like SDK bugs, so it is
// checked rather than trusted.
func (c *Contract) Validate() []string {
	var errs []string

	check := func(table, key string, rule Rule, where string) {
		// The load-bearing one: you cannot canonicalize on something you deleted.
		if rule.Identity && rule.Disposition == Drop {
			errs = append(errs, fmt.Sprintf(
				"%s%s: identity:true with disposition \"drop\" — nothing downstream can ever see it", where, key))
		}
		if rule.Disposition == Derive {
			if rule.To == "" {
				errs = append(errs, fmt.Sprintf("%s%s: derive without \"to\"", where, key))
			}
			if rule.Rule == "" {
				errs = append(errs, fmt.Sprintf("%s%s: derive without \"rule\"", where, key))
			}
			target, ok := c.table(table)[rule.To]
			if rule.To != "" && !ok {
				errs = append(errs, fmt.Sprintf("%s%s: derive target %q is not classified", where, key, rule.To))
			}
			// A derive target is an output, so it never appears as an input key
			// and the run audit is structurally blind to it.
			if ok && target.Status != Derived {
				errs = append(errs, fmt.Sprintf(
					"%s%s: derive target %q has status %q — must be \"derived\"", where, key, rule.To, target.Status))
			}
			// The raw input is dropped, so it cannot itself be identity-bearing.
			if rule.Identity {
				errs = append(errs, fmt.Sprintf(
					"%s%s: derive input cannot be identity — put it on the target (%q)", where, key, rule.To))
			}
		}
		if rule.Disposition != Derive && (rule.To != "" || rule.Rule != "") {
			errs = append(errs, fmt.Sprintf(
				"%s%s: \"to\"/\"rule\" are meaningless without disposition \"derive\"", where, key))
		}
	}

	for _, table := range []string{"attributes", "resource"} {
		keys := make([]string, 0, len(c.table(table)))
		for k := range c.table(table) {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			check(table, k, c.table(table)[k], table+".")
		}
	}

	scopes := make([]string, 0, len(c.Overrides))
	for s := range c.Overrides {
		scopes = append(scopes, s)
	}
	sort.Strings(scopes)
	for _, scope := range scopes {
		keys := make([]string, 0, len(c.Overrides[scope]))
		for k := range c.Overrides[scope] {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			check("attributes", k, c.Overrides[scope][k], "overrides["+scope+"].")
		}
	}

	// There is nothing to derive a status description into, and no third state.
	// Checked rather than assumed because the collector generator reads this field
	// too, and an unrecognised value there would silently emit no statement at
	// all — a leak that looks like a passing build.
	if c.StatusDescription != Keep && c.StatusDescription != Drop {
		errs = append(errs, fmt.Sprintf(
			"statusDescription: %q — must be \"keep\" or \"drop\"", c.StatusDescription))
	}

	return errs
}
