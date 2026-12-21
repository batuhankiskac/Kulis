package adaptertest

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/jsx"
)

// HomeScanner is a small stand-in for the registry in adapter behaviour tests: it discovers and parses files (a json
// document is one record, jsonl lines are records; invalid JSON is dropped like the tailer does) with one
// FileState per path, and reads every sqlite source read-only with a cursor kept per database between scans.
type HomeScanner struct {
	Ad      adapters.Adapter
	Env     adapters.Env
	states  map[string]*adapters.FileState
	cursors map[string]any
}

// NewHomeScanner returns a scanner for ad over a home directory (linux platform, real clock).
func NewHomeScanner(ad adapters.Adapter, home string) *HomeScanner {
	return &HomeScanner{Ad: ad, Env: adapters.Env{Home: home, Platform: "linux", Vars: map[string]string{}}, states: map[string]*adapters.FileState{}, cursors: map[string]any{}}
}

// Scan runs one full pass and returns the events of this pass.
func (s *HomeScanner) Scan(t *testing.T) []event.Event {
	t.Helper()
	var out []event.Event
	for _, ref := range s.Ad.Discover(s.Env, adapters.DiscoverOpts{}) {
		st, err := os.Stat(ref.Path)
		if err != nil {
			t.Fatal(err)
		}
		b, err := os.ReadFile(ref.Path)
		if err != nil {
			t.Fatal(err)
		}
		var recs []adapters.Record
		if ref.Kind == "jsonl" {
			off := int64(0)
			for _, l := range bytes.SplitAfter(b, []byte("\n")) {
				line := bytes.TrimRight(l, "\r\n")
				if len(bytes.TrimSpace(line)) > 0 && json.Valid(line) {
					recs = append(recs, adapters.Record{Raw: line, Offset: off})
				}
				off += int64(len(l))
			}
		} else if json.Valid(b) {
			recs = append(recs, adapters.Record{Raw: b})
		}
		fs := s.states[ref.Path]
		if fs == nil {
			fs = &adapters.FileState{}
			s.states[ref.Path] = fs
		}
		out = append(out, s.Ad.Parse(ref, recs, &adapters.ParseCtx{Now: jsx.NowMs(), MtimeMs: float64(st.ModTime().UnixNano()) / 1e6, Size: st.Size(), FileState: fs})...)
	}
	if sq, ok := s.Ad.(adapters.SQLite); ok {
		for _, p := range sq.SQLitePaths(s.Env, 0) {
			db, err := sql.Open("sqlite", "file:"+p+"?mode=ro")
			if err != nil {
				t.Fatal(err)
			}
			db.SetMaxOpenConns(1)
			evs, next, err := sq.SQLiteRead(db, s.cursors[p], p, 0)
			db.Close()
			if err != nil {
				t.Fatal(err)
			}
			s.cursors[p] = next
			out = append(out, evs...)
		}
	}
	return out
}

// LastUsage mirrors the store's replace-by-key: the last usage event per key, in first-seen key order.
func LastUsage(evs []event.Event) []event.Event {
	idx := map[string]int{}
	var out []event.Event
	for _, e := range evs {
		if e.Type != "usage" {
			continue
		}
		if i, ok := idx[e.Key]; ok {
			out[i] = e
			continue
		}
		idx[e.Key] = len(out)
		out = append(out, e)
	}
	return out
}

// WriteFixture writes a fixture file (strings and byte slices as-is, anything else as JSON), creating directories.
func WriteFixture(t *testing.T, p string, body any) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	var b []byte
	switch x := body.(type) {
	case string:
		b = []byte(x)
	case []byte:
		b = x
	default:
		var err error
		if b, err = json.Marshal(x); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
}

// JSONLines joins values as JSON lines.
func JSONLines(vs ...any) string {
	var sb bytes.Buffer
	for _, v := range vs {
		b, _ := json.Marshal(v)
		sb.Write(b)
		sb.WriteByte('\n')
	}
	return sb.String()
}

// ExecDB creates (or opens) a writable sqlite database at p and runs the statements.
func ExecDB(t *testing.T, p string, stmts ...string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", p)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, q := range stmts {
		if _, err := db.Exec(q); err != nil {
			t.Fatalf("%v: %s", err, q)
		}
	}
}

// ISO is new Date(ms).toISOString().
func ISO(ms float64) string {
	return time.UnixMilli(int64(ms)).UTC().Format("2006-01-02T15:04:05.000Z")
}
