package instrumentation

// The Go half of the drift control. It runs the same fixture files as
// packages/contract's reference runner — the same bytes on disk, not a
// translated copy — so a disagreement between the two implementations shows up
// here rather than as unexplained non-determinism in the harness three issues
// later.
//
// Reads the fixtures by relative path rather than embedding them: they are test
// input, not something this package ships.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
)

const contractSource = "../contract/contract.json"
const fixtureDir = "../contract/fixtures"

type spanFixture struct {
	Name       string         `json:"name"`
	Scope      string         `json:"scope"`
	Table      string         `json:"table"`
	Attributes map[string]any `json:"attributes"`
	Expect     struct {
		Wire     map[string]any `json:"wire"`
		Identity map[string]any `json:"identity"`
		Drift    []struct {
			Kind string `json:"kind"`
			Key  string `json:"key"`
		} `json:"drift"`
	} `json:"expect"`
}

type ruleFixture struct {
	Rule  string `json:"rule"`
	Cases []struct {
		In  any    `json:"in"`
		Out any    `json:"out"`
		Why string `json:"why"`
	} `json:"cases"`
}

func loadJSON(t *testing.T, path string, into any) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("reading %s: %v", path, err)
	}
	if err := json.Unmarshal(raw, into); err != nil {
		t.Fatalf("parsing %s: %v", path, err)
	}
}

// TestContractCopyMatchesSource is what makes the embedded copy safe.
//
// //go:embed cannot reach outside this module, so packages/contract/contract.json
// has to be duplicated here. A duplicate that can drift silently would defeat
// the entire premise of a single source of truth, so the build fails the moment
// the two differ. Re-sync with `make contract-sync`.
func TestContractCopyMatchesSource(t *testing.T) {
	source, err := os.ReadFile(contractSource)
	if err != nil {
		t.Fatalf("reading %s: %v", contractSource, err)
	}
	if string(source) != string(contractJSON) {
		t.Fatalf("packages/go/contract.json has drifted from %s — run `make contract-sync`", contractSource)
	}
}

func TestContractInvariants(t *testing.T) {
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range c.Validate() {
		t.Errorf("invariant: %s", e)
	}
}

// TestURLRouteFixtures is the case that most needs a second implementation.
// Go's RE2 and JavaScript's regex engine differ, and net/url and the WHATWG URL
// parser differ again; this is where that would surface.
func TestURLRouteFixtures(t *testing.T) {
	var fixtures []ruleFixture
	loadJSON(t, filepath.Join(fixtureDir, "rules.json"), &fixtures)

	ran := 0
	for _, fx := range fixtures {
		builtin, ok := Builtins[fx.Rule]
		if !ok {
			// A rule named in the contract but not implemented is a recorded
			// gap, not a failure. Every rule in the contract has a builtin as of
			// PRO-77, so nothing takes this path today.
			t.Logf("gap: no builtin named %q; %d cases skipped", fx.Rule, len(fx.Cases))
			continue
		}
		for _, c := range fx.Cases {
			ran++
			got, ok := builtin(c.In)
			if !ok {
				got = nil
			}
			if !reflect.DeepEqual(got, c.Out) {
				t.Errorf("%s(%v) = %v, want %v", fx.Rule, c.In, got, c.Out)
			}
		}
	}
	if ran == 0 {
		t.Fatal("no rule cases ran — fixtures missing?")
	}
	t.Logf("%d rule cases", ran)
}

func TestSpanFixtures(t *testing.T) {
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}

	var fixtures []spanFixture
	loadJSON(t, filepath.Join(fixtureDir, "spans.json"), &fixtures)
	if len(fixtures) == 0 {
		t.Fatal("no span fixtures")
	}

	seen := map[string]map[string]bool{
		"attributes": {},
		"resource":   {},
	}

	for _, fx := range fixtures {
		t.Run(fx.Name, func(t *testing.T) {
			table := fx.Table
			if table == "" {
				table = "attributes"
			}
			// Event keys are audited as attributes: presence is a question about
			// the flat key namespace, and exception.type appearing on an event is
			// the only way it ever appears at all.
			bucket := "attributes"
			if table == "resource" {
				bucket = "resource"
			}
			for k := range fx.Attributes {
				seen[bucket][k] = true
			}

			var applied Applied
			switch table {
			case "resource":
				applied = c.ApplyResource(fx.Attributes)
			case "event":
				applied = c.ApplyEvent(fx.Scope, fx.Attributes)
			default:
				applied = c.ApplySpan(fx.Scope, fx.Attributes)
			}

			if !reflect.DeepEqual(applied.Wire, fx.Expect.Wire) {
				t.Errorf("wire\n   got  %v\n   want %v", applied.Wire, fx.Expect.Wire)
			}
			if !reflect.DeepEqual(applied.Identity, fx.Expect.Identity) {
				t.Errorf("identity\n   got  %v\n   want %v", applied.Identity, fx.Expect.Identity)
			}

			gotDrift := make([]string, 0, len(applied.Drift))
			for _, d := range applied.Drift {
				gotDrift = append(gotDrift, d.Kind+":"+d.Key)
			}
			wantDrift := make([]string, 0, len(fx.Expect.Drift))
			for _, d := range fx.Expect.Drift {
				wantDrift = append(wantDrift, d.Kind+":"+d.Key)
			}
			sort.Strings(gotDrift)
			sort.Strings(wantDrift)
			if !reflect.DeepEqual(gotDrift, wantDrift) {
				t.Errorf("drift\n   got  %v\n   want %v", gotDrift, wantDrift)
			}

			// Identity must be a subset of wire: you cannot canonicalize on
			// something that was deleted.
			for k := range applied.Identity {
				if _, ok := applied.Wire[k]; !ok {
					t.Errorf("identity key %s is absent from wire", k)
				}
			}
		})
	}

	// Presence is only meaningful across a whole run — a click span legitimately
	// carries no db.system.name.
	for _, table := range []string{"attributes", "resource"} {
		keys := make([]string, 0, len(seen[table]))
		for k := range seen[table] {
			keys = append(keys, k)
		}
		for _, d := range c.AuditRun(keys, table) {
			if IsFailure(d) {
				t.Errorf("run audit (%s): %s: %s — %s", table, d.Kind, d.Key, d.Detail)
			} else {
				t.Logf("gap: %s: %s", d.Kind, d.Key)
			}
		}
	}
}
