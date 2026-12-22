// Package sessusage keeps bounded per-session usage records keyed by event key (port of core/session-usage.js).
//
// Record ignores malformed records (missing key/sid, non-finite ts). Tokens are finite and non-negative; unknown
// prices stay nil (JSON null), never 0. Replacing a key refreshes its insertion order; the oldest entry is dropped
// past the per-session cap. List returns fresh rows sorted by ts, ties in insertion order.
package sessusage

import (
	"math"
	"sort"
	"strings"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

const (
	maxKeyLen   = 200
	maxSidLen   = 200
	maxModelLen = 120
	maxBasisLen = 60
)

// Rec is the input of Record.
type Rec struct {
	Key, Sid               string
	Ts                     float64
	Model, Provider, Basis string
	Tokens                 *event.Tokens
	ApiEquivalentUsd       *float64
	BilledUsd              *float64
	DurationMs, TtftMs     *float64
}

// Tokens of a row.
type Tokens struct {
	In         float64 `json:"in"`
	Out        float64 `json:"out"`
	CacheRead  float64 `json:"cacheRead"`
	CacheWrite float64 `json:"cacheWrite"`
}

// Row is one /api/session usage row.
type Row struct {
	Key              string   `json:"key"`
	Sid              string   `json:"sid"`
	Ts               float64  `json:"ts"`
	Model            *string  `json:"model"`
	Provider         *string  `json:"provider"`
	Tokens           Tokens   `json:"tokens"`
	ApiEquivalentUsd *float64 `json:"apiEquivalentUsd"`
	BilledUsd        *float64 `json:"billedUsd"`
	Basis            *string  `json:"basis"`
	DurationMs       *float64 `json:"durationMs"`
	TtftMs           *float64 `json:"ttftMs"`
	seq              uint64
}

type sess struct {
	rows map[string]*Row
}

// Usage is the per-session store. Not safe for concurrent use.
type Usage struct {
	cap      int
	seq      uint64
	sessions map[string]*sess
}

// New with the per-session cap (default 240 when < 1).
func New(maxPerSession int) *Usage {
	if maxPerSession < 1 {
		maxPerSession = 240
	}
	return &Usage{cap: maxPerSession, sessions: map[string]*sess{}}
}

func fin(f float64) bool { return !math.IsNaN(f) && !math.IsInf(f, 0) }

func clean(s string, max int) *string {
	t := jsx.Slice(strings.TrimSpace(s), 0, max)
	t = strings.TrimSpace(t)
	if t == "" {
		return nil
	}
	return &t
}

func opt(p *float64) *float64 {
	if p == nil || !fin(*p) {
		return nil
	}
	v := *p
	return &v
}

func tok(v int64) float64 {
	if v < 0 {
		return 0
	}
	return float64(v)
}

// Record stores one usage row (replace-by-key).
func (u *Usage) Record(r Rec) {
	key, sid := clean(r.Key, maxKeyLen), clean(r.Sid, maxSidLen)
	if key == nil || sid == nil || !fin(r.Ts) {
		return
	}
	row := &Row{Key: *key, Sid: *sid, Ts: r.Ts, Model: clean(r.Model, maxModelLen), Provider: clean(r.Provider, maxModelLen),
		ApiEquivalentUsd: opt(r.ApiEquivalentUsd), BilledUsd: opt(r.BilledUsd), Basis: clean(r.Basis, maxBasisLen),
		DurationMs: opt(r.DurationMs), TtftMs: opt(r.TtftMs)}
	if t := r.Tokens; t != nil {
		row.Tokens = Tokens{tok(t.In), tok(t.Out), tok(t.CacheRead), tok(t.CacheWrite)}
	}
	s := u.sessions[*sid]
	if s == nil {
		s = &sess{rows: map[string]*Row{}}
		u.sessions[*sid] = s
	}
	u.seq++
	row.seq = u.seq
	s.rows[*key] = row
	for len(s.rows) > u.cap {
		var oldK string
		var old *Row // the oldest by time: a call priced again later arrives last but is not a new one (R101-B3)
		for k, v := range s.rows {
			if old == nil || v.Ts < old.Ts || v.Ts == old.Ts && v.seq < old.seq {
				oldK, old = k, v
			}
		}
		delete(s.rows, oldK)
	}
}

// Forget drops a session's rows (the Go app calls it when a session is forgotten).
func (u *Usage) Forget(sid string) { delete(u.sessions, sid) }

// List returns copies of a session's rows sorted by ts (ties in insertion order).
func (u *Usage) List(sid string) []Row {
	s := u.sessions[sid]
	if s == nil {
		return []Row{}
	}
	out := make([]Row, 0, len(s.rows))
	for _, r := range s.rows {
		out = append(out, *r)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Ts != out[j].Ts {
			return out[i].Ts < out[j].Ts
		}
		return out[i].seq < out[j].seq
	})
	return out
}
