// Package vibetest holds test helpers for the vibe, agy, pi, qwen, gemini and copilot adapter tests: a minimal
// registry stand-in (discover, tailer-like reads, parse, sqlite reads) and token sums.
package vibetest

import (
	"database/sql"
	"encoding/json"
	"os"
	"strings"

	"kulis/internal/adapters"
	"kulis/internal/event"
)

// Scanner is a minimal stand-in for the registry in adapter tests: discover, read each file the way the tailer
// does (JSONL lines with offsets, a json document as one record, mtime refs without records) and parse it with
// a FileState kept per path; sqlite sources are read with a cursor kept per database. Open is the database opener
// (nil = sqlite sources are skipped); the caller registers the driver.
type Scanner struct {
	Ad      adapters.Adapter
	Env     adapters.Env
	Opts    adapters.DiscoverOpts
	Open    func(path string) (*sql.DB, error)
	states  map[string]*adapters.FileState
	offsets map[string]int64
	cursors map[string]any
	reset   map[string]bool
}

// NodeMtimeMs is Node's stat.mtimeMs for a file (0 when the stat fails).
func NodeMtimeMs(p string) float64 {
	fi, err := os.Stat(p)
	if err != nil {
		return 0
	}
	t := fi.ModTime()
	return float64(float64(t.Unix())*1e3) + float64(t.Nanosecond())/1e6
}

// Scan runs one registry-like pass and returns the events. JSONL files are read incrementally from the last
// offset; a file that shrank is re-read from 0 with a fresh FileState once it has lines again (see internal/registry).
func (s *Scanner) Scan() []event.Event {
	if s.states == nil {
		s.states, s.offsets, s.cursors, s.reset = map[string]*adapters.FileState{}, map[string]int64{}, map[string]any{}, map[string]bool{}
	}
	opts := s.Opts
	if opts.SinceMs == 0 {
		opts.SinceMs = 1e12 // everything since 2001
	}
	var out []event.Event
	for _, ref := range s.Ad.Discover(s.Env, opts) {
		b, _ := os.ReadFile(ref.Path)
		st := s.states[ref.Path]
		var recs []adapters.Record
		switch ref.Kind {
		case "jsonl":
			from := s.offsets[ref.Path]
			if st == nil {
				st = &adapters.FileState{}
			}
			if int64(len(b)) < from {
				s.reset[ref.Path], from = true, 0
			}
			off := from
			for _, l := range strings.SplitAfter(string(b[from:]), "\n") {
				if !strings.HasSuffix(l, "\n") {
					break // partial last line: read next time
				}
				line := strings.TrimRight(l, "\r\n")
				if strings.TrimSpace(line) != "" && json.Valid([]byte(line)) {
					recs = append(recs, adapters.Record{Raw: []byte(line), Offset: off})
				}
				off += int64(len(l))
			}
			s.offsets[ref.Path] = off
			// A rewritten file starts a fresh state, but only once the re-read brings lines (see internal/registry).
			if s.reset[ref.Path] {
				if len(recs) == 0 {
					continue
				}
				st, s.reset[ref.Path] = &adapters.FileState{}, false
			}
		case "json":
			st = &adapters.FileState{}
			if json.Valid(b) {
				recs = append(recs, adapters.Record{Raw: b})
			}
		default:
			st = &adapters.FileState{}
		}
		s.states[ref.Path] = st
		out = append(out, s.Ad.Parse(ref, recs, &adapters.ParseCtx{Now: s.Env.Now, MtimeMs: NodeMtimeMs(ref.Path), Size: int64(len(b)), FileState: st})...)
	}
	if sq, ok := s.Ad.(adapters.SQLite); ok && s.Open != nil {
		for _, p := range sq.SQLitePaths(s.Env, 0) {
			db, err := s.Open(p)
			if err != nil {
				continue
			}
			evs, next, err := sq.SQLiteRead(db, s.cursors[p], p, 0)
			db.Close()
			if err == nil {
				s.cursors[p] = next
				out = append(out, evs...)
			}
		}
	}
	return out
}

// Usage keeps the last usage event per key (the store's replace-by-key), in first-seen key order.
func Usage(evs []event.Event) []event.Event {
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

// Sum adds one token field ("in", "out", "cacheRead", "cacheWrite") over Usage(evs).
func Sum(evs []event.Event, field string) int64 {
	var n int64
	for _, e := range Usage(evs) {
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

// Put writes a test file under dir (creating parents): a string as is, a []any as JSONL, anything else as JSON.
func Put(p string, content any) error {
	if err := os.MkdirAll(dirOf(p), 0o755); err != nil {
		return err
	}
	var b []byte
	switch c := content.(type) {
	case string:
		b = []byte(c)
	case []byte:
		b = c
	case []any:
		var sb strings.Builder
		for _, o := range c {
			j, _ := json.Marshal(o)
			sb.Write(j)
			sb.WriteByte('\n')
		}
		b = []byte(sb.String())
	default:
		b, _ = json.Marshal(c)
	}
	return os.WriteFile(p, b, 0o600)
}

func dirOf(p string) string {
	i := strings.LastIndexAny(p, `/\`)
	if i <= 0 {
		return "."
	}
	return p[:i]
}
