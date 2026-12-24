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
	"kulis/internal/harness"
	"kulis/internal/jsx"
	"kulis/internal/registry"
	"kulis/internal/safe"
	"kulis/internal/tailer"
)

// Scanner reads a synthetic home with one adapter through the real registry, tailer and read allowlist, as the app
// does. The caller registers the sqlite driver when the adapter reads databases.
type Scanner struct{ reg *registry.Registry }

// NewScanner returns a scanner for ad. A zero env.Now means the real clock.
func NewScanner(ad adapters.Adapter, env harness.Env) *Scanner {
	guard := func(id, p string) error { return safe.AssertReadable(id, p, env) }
	now := jsx.NowMs
	if env.Now != 0 {
		now = func() float64 { return env.Now }
	}
	return &Scanner{registry.New([]adapters.Adapter{ad}, registry.Options{
		Env: env, Now: now, Guard: guard, Tailer: tailer.New(tailer.Options{Guard: guard}),
		SinceMs: 1e12, // everything since 2001
		OpenSQLite: func(p string) (*sql.DB, error) {
			db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(p)+"?mode=ro")
			if err == nil {
				db.SetMaxOpenConns(1)
			}
			return db, err
		},
	})}
}

// NewHomeScanner returns a scanner for ad over a home directory (linux platform, real clock).
func NewHomeScanner(ad adapters.Adapter, home string) *Scanner {
	return NewScanner(ad, harness.Env{Home: home, Platform: "linux"})
}

// Scan runs one full pass and returns the events of what is new since the last one.
func (s *Scanner) Scan() (out []event.Event) {
	s.reg.Scan(nil, func(evs []event.Event) { out = append(out, evs...) })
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

// Sum adds one token field ("in", "out", "cacheRead", "cacheWrite") over LastUsage(evs).
func Sum(evs []event.Event, field string) int64 {
	var n int64
	for _, e := range LastUsage(evs) {
		if e.Tokens == nil {
			continue
		}
		switch field {
		case "in":
			n += e.Tokens.In
		case "out":
			n += e.Tokens.Out
		case "cacheRead":
			n += e.Tokens.CacheRead
		case "cacheWrite":
			n += e.Tokens.CacheWrite
		}
	}
	return n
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
