package adaptertest

import (
	"compress/gzip"
	"database/sql"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"reflect"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/jsx"

	// modernc.org/sqlite: pure-Go SQLite, the driver the core opens adapter databases with; the sqlite parity
	// cases replay their SQL scripts in an in-memory database.
	_ "modernc.org/sqlite"
)

// GroupGolden is a per-package golden recorded from the original JS implementation; frozen: parse cases (as in golden.json.gz
// of this package) plus sqlite cases.
type GroupGolden struct {
	GenNow float64 `json:"genNow"`
	Cases  []struct {
		Case
		Expect Result `json:"expect"`
	} `json:"cases"`
	DBCases []DBCase `json:"dbCases"`
}

// DBCase is one sqlite scenario: SQL run step by step, each step followed by sqlite.read() calls that carry the
// cursor forward (a step may set the cursor explicitly).
type DBCase struct {
	Name    string   `json:"name"`
	Adapter string   `json:"adapter"`
	Steps   []DBStep `json:"steps"`
}

// DBStep is one step of a DBCase.
type DBStep struct {
	SQL    []string        `json:"sql"`
	Cursor json.RawMessage `json:"cursor"` // nil = keep the cursor of the previous read
	Reads  []DBRead        `json:"reads"`
}

// DBRead is the expected result of one read. A ts the JS took from the clock is the string "NOW".
type DBRead struct {
	Events []any `json:"events"`
	Cursor any   `json:"cursor"`
	Throws bool  `json:"throws"`
}

// LoadGroupGolden reads a gzipped golden file.
func LoadGroupGolden(t *testing.T, path string) *GroupGolden {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	var g GroupGolden
	if err := json.NewDecoder(zr).Decode(&g); err != nil {
		t.Fatal(err)
	}
	return &g
}

// CheckParseGolden runs every parse case of g through ad and reports differences.
func CheckParseGolden(t *testing.T, ad adapters.Adapter, g *GroupGolden, minCases int) {
	t.Helper()
	if len(g.Cases) < minCases {
		t.Fatalf("golden has only %d parse cases", len(g.Cases))
	}
	bad := 0
	for i, c := range g.Cases {
		got := RunGo(ad, c.Case)
		if d := Diff(c.Expect, got); d != "" {
			bad++
			if bad <= 6 {
				b, _ := json.Marshal(c.Batches)
				t.Errorf("case %d (%s, %s):\n%s\ninput: %.1500s", i, c.Name, c.Ref.Path, d, b)
			}
		}
	}
	if bad > 0 {
		t.Errorf("%d of %d parse cases differ", bad, len(g.Cases))
	}
}

// nowMarks replaces a ts within [t0, t1] (a clock fallback) with "NOW", as the generator does.
func nowMarks(evs []any, t0, t1 float64) []any {
	for _, e := range evs {
		if m, ok := e.(map[string]any); ok {
			if ts, ok := m["ts"].(float64); ok && ts >= t0 && ts <= t1 {
				m["ts"] = "NOW"
			}
			if m["sessionId"] == "" {
				delete(m, "sessionId") // the JS view drops empty strings; the Go view always has sessionId
			}
		}
	}
	return evs
}

// CheckDBGolden replays every sqlite case of g against ad (in-memory modernc database).
func CheckDBGolden(t *testing.T, ad adapters.SQLite, g *GroupGolden, minCases int) {
	t.Helper()
	if len(g.DBCases) < minCases {
		t.Fatalf("golden has only %d sqlite cases", len(g.DBCases))
	}
	bad := 0
	for ci, c := range g.DBCases {
		if d := runDBCase(ad, c); d != "" {
			bad++
			if bad <= 6 {
				t.Errorf("sqlite case %d (%s):\n%s", ci, c.Name, d)
			}
		}
	}
	if bad > 0 {
		t.Errorf("%d of %d sqlite cases differ", bad, len(g.DBCases))
	}
}

func runDBCase(ad adapters.SQLite, c DBCase) string {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		return err.Error()
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	var cursor any
	for si, s := range c.Steps {
		for _, q := range s.SQL {
			if _, err := db.Exec(q); err != nil {
				return fmt.Sprintf("step %d: %v", si, err)
			}
		}
		if s.Cursor != nil {
			cursor = nil
			_ = json.Unmarshal(s.Cursor, &cursor)
		}
		for ri, want := range s.Reads {
			t0 := jsx.NowMs()
			evs, next, err := ad.SQLiteRead(db, cursor, "", 0)
			t1 := jsx.NowMs()
			if want.Throws != (err != nil) {
				return fmt.Sprintf("step %d read %d: want throws=%v, got err=%v", si, ri, want.Throws, err)
			}
			if err != nil {
				continue
			}
			cursor = next
			got := Canon(map[string]any{"events": nowMarks(Views(evs), t0, t1), "cursor": next})
			exp := Canon(map[string]any{"events": want.Events, "cursor": want.Cursor})
			if exp.(map[string]any)["events"] == nil {
				exp.(map[string]any)["events"] = []any{}
			}
			if !reflect.DeepEqual(exp, got) {
				return fmt.Sprintf("step %d read %d:\n%s", si, ri, describe(exp.(map[string]any), got.(map[string]any)))
			}
		}
	}
	return ""
}

func describe(want, got map[string]any) string {
	out := ""
	if !reflect.DeepEqual(want["cursor"], got["cursor"]) {
		out += fmt.Sprintf("cursor: want %v got %v\n", want["cursor"], got["cursor"])
	}
	we, _ := want["events"].([]any)
	ge, _ := got["events"].([]any)
	if len(we) != len(ge) {
		out += fmt.Sprintf("event count: want %d got %d\n", len(we), len(ge))
	}
	shown := 0
	for i := 0; i < int(math.Max(float64(len(we)), float64(len(ge)))) && shown < 4; i++ {
		var a, b any
		if i < len(we) {
			a = we[i]
		}
		if i < len(ge) {
			b = ge[i]
		}
		if !reflect.DeepEqual(a, b) {
			wa, _ := json.Marshal(a)
			gb, _ := json.Marshal(b)
			out += fmt.Sprintf("  #%d want %s\n      got  %s\n", i, wa, gb)
			shown++
		}
	}
	return out
}
