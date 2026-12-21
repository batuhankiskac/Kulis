package adaptertest_test

// Parity with the JS adapters vibe, agy, pi, qwen, gemini and copilot: golden_vibe.json.gz is recorded from the JS
// test suite by testdata/gen_vibe.mjs (every parse() call those tests make, plus agy sqlite.read() calls with a
// snapshot of the tables they read).

import (
	"compress/gzip"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/adapters/adaptertest"
	"kulis/internal/adapters/agy"
	"kulis/internal/adapters/copilot"
	"kulis/internal/adapters/gemini"
	"kulis/internal/adapters/pi"
	"kulis/internal/adapters/qwen"
	"kulis/internal/adapters/vibe"

	// Registers the "sqlite" database/sql driver (agy's conversation databases are read through it).
	_ "modernc.org/sqlite"
)

var vibeGroup = map[string]adapters.Adapter{
	vibe.ID: vibe.New(), agy.ID: agy.New(), pi.ID: pi.New(), qwen.ID: qwen.New(), gemini.ID: gemini.New(), copilot.ID: copilot.New(),
}

type vibeCase struct {
	adaptertest.Case
	Ref    vibeRef            `json:"ref"`
	Expect adaptertest.Result `json:"expect"`
}

type vibeRef struct {
	adaptertest.Ref
	Layout string `json:"layout,omitempty"`
}

type agyTable struct {
	SQL  string   `json:"sql"`
	Cols []string `json:"cols"`
	Rows [][]any  `json:"rows"`
}

type agyRead struct {
	Name   string              `json:"name"`
	Path   string              `json:"path"`
	Base   string              `json:"base"`
	Mtime  *float64            `json:"mtime"`
	Cursor any                 `json:"cursor"`
	Tables map[string]agyTable `json:"tables"`
	Expect struct {
		Events []any `json:"events"`
		Cursor any   `json:"cursor"`
	} `json:"expect"`
}

type vibeGolden struct {
	Cases []vibeCase `json:"cases"`
	Reads []agyRead  `json:"reads"`
}

func loadVibeGolden(t *testing.T) *vibeGolden {
	t.Helper()
	f, err := os.Open(filepath.Join("testdata", "golden_vibe.json.gz"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zr, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	var g vibeGolden
	dec := json.NewDecoder(zr)
	dec.UseNumber()
	if err := dec.Decode(&g); err != nil {
		t.Fatal(err)
	}
	return &g
}

func runVibeCase(ad adapters.Adapter, c vibeCase) adaptertest.Result {
	ref := c.Ref.SourceRef()
	if c.Ref.Layout != "" {
		ref.Extra = map[string]string{"layout": c.Ref.Layout}
	}
	fs := &adapters.FileState{}
	var res adaptertest.Result
	for _, b := range c.Batches {
		var recs []adapters.Record
		for _, l := range b.Lines {
			if json.Valid([]byte(l.Line)) {
				recs = append(recs, adapters.Record{Raw: []byte(l.Line), Offset: l.Offset})
			}
		}
		evs := ad.Parse(ref, recs, &adapters.ParseCtx{Now: b.Ctx.Now, MtimeMs: b.Ctx.MtimeMs, FileState: fs})
		res.Events = append(res.Events, adaptertest.Views(evs)...)
	}
	res.Unknown, res.Recognized = fs.Unknown, fs.Recognized
	if res.Events == nil {
		res.Events = []any{}
	}
	return res
}

func TestGoldenVibeGroupParse(t *testing.T) {
	g := loadVibeGolden(t)
	per := map[string]int{}
	bad := 0
	for i, c := range g.Cases {
		ad := vibeGroup[c.Adapter]
		if ad == nil {
			t.Fatalf("case %d: unknown adapter %q", i, c.Adapter)
		}
		per[c.Adapter]++
		// A batch stamped 0 (ctx.now: 0, no stat) means "now" to the Go adapters (0 = absent): such cases
		// only match when every event carries its own timestamp; they are compared all the same.
		got := runVibeCase(ad, c)
		if d := adaptertest.Diff(numbers(c.Expect), got); d != "" {
			bad++
			if bad <= 8 {
				t.Errorf("case %d (%s, %s %s):\n%s", i, c.Name, c.Adapter, c.Ref.SessionHint, d)
			}
		}
	}
	for _, id := range []string{vibe.ID, agy.ID, pi.ID, qwen.ID, gemini.ID, copilot.ID} {
		if per[id] == 0 {
			t.Errorf("no golden case for %s", id)
		}
	}
	if bad > 0 {
		t.Errorf("%d of %d cases differ", bad, len(g.Cases))
	}
	t.Logf("cases per adapter: %v", per)
}

// numbers turns json.Number values back into float64 (the golden is decoded with UseNumber for the sqlite cells).
func numbers(r adaptertest.Result) adaptertest.Result {
	r.Events = fixNums(r.Events).([]any)
	return r
}

func fixNums(v any) any {
	switch x := v.(type) {
	case json.Number:
		f, _ := x.Float64()
		return f
	case []any:
		out := make([]any, len(x))
		for i, y := range x {
			out[i] = fixNums(y)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, y := range x {
			out[k] = fixNums(y)
		}
		return out
	}
	return v
}

// cellValue decodes a snapshot cell: {b: base64} blob, {i: digits} bigint, or a plain JSON value.
func cellValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		if b, ok := x["b"].(string); ok {
			out, _ := base64.StdEncoding.DecodeString(b)
			return out
		}
		if s, ok := x["i"].(string); ok {
			n, _ := strconv.ParseInt(s, 10, 64)
			return n
		}
	case json.Number:
		if n, err := x.Int64(); err == nil {
			return n
		}
		f, _ := x.Float64()
		return f
	}
	return v
}

func buildAgyDB(t *testing.T, dir string, tables map[string]agyTable) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(dir, "rebuilt.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	for name, tb := range tables {
		if _, err := db.Exec(tb.SQL); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		cols := `rowid, "` + strings.Join(tb.Cols, `", "`) + `"`
		q := `INSERT INTO "` + name + `" (` + cols + `) VALUES (?` + strings.Repeat(",?", len(tb.Cols)) + `)`
		for _, r := range tb.Rows {
			args := make([]any, len(r))
			for i, c := range r {
				args[i] = cellValue(c)
			}
			if _, err := db.Exec(q, args...); err != nil {
				t.Fatalf("%s insert: %v", name, err)
			}
		}
	}
	return db
}

func TestGoldenAgyReads(t *testing.T) {
	g := loadVibeGolden(t)
	if len(g.Reads) == 0 {
		t.Fatal("no agy sqlite reads in the golden")
	}
	sq := agy.New().(adapters.SQLite)
	for i, r := range g.Reads {
		dir := t.TempDir()
		db := buildAgyDB(t, dir, r.Tables)
		p := r.Path
		if r.Mtime != nil {
			// The reader stats the database path for its fallback time: recreate the file with that mtime.
			p = filepath.Join(dir, r.Base)
			if err := os.WriteFile(p, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			ns := int64(math.Round(*r.Mtime * 1e6))
			mt := time.Unix(0, ns)
			if err := os.Chtimes(p, mt, mt); err != nil {
				t.Fatal(err)
			}
		}
		evs, next, err := sq.SQLiteRead(db, fixNums(r.Cursor), p, 0)
		db.Close()
		if err != nil {
			t.Errorf("read %d (%s): %v", i, r.Name, err)
			continue
		}
		want := adaptertest.Canon(fixNums(r.Expect.Events))
		got := adaptertest.Canon(adaptertest.Views(evs))
		if !reflect.DeepEqual(want, got) {
			wj, _ := json.Marshal(want)
			gj, _ := json.Marshal(got)
			t.Errorf("read %d (%s) events:\n  want %s\n  got  %s", i, r.Name, wj, gj)
		}
		if w, gc := adaptertest.Canon(fixNums(r.Expect.Cursor)), adaptertest.Canon(next); !reflect.DeepEqual(w, gc) {
			t.Errorf("read %d (%s) cursor: want %v got %v", i, r.Name, w, gc)
		}
	}
}
