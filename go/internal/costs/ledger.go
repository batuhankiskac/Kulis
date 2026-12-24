// Package costs is the book of what every call costs: counted once per usage key, replaced when the call is written or
// priced again, and gone with its session. Pending holds the calls that cannot be priced yet.
//
// Not safe for concurrent use (the app serialises ingest).
package costs

import (
	"math"

	"kulis/internal/jsx"
)

// Price is what one call costs. A nil amount is not known.
type Price struct {
	Api, Billed *float64
	CacheSaved  *float64
	Basis       string // billed | notional | unpriced ("" = unpriced)
}

// call is one booked call; it is subtracted exactly as it was added.
type call struct {
	sid                string
	api, billed, saved float64
	hasBilled          int
	hasSaved           int
	basis              string
}

type session struct {
	api, billed, saved float64
	billedN, savedN    int
	byBasis            map[string]int
}

func (s *session) add(c call, sign int) {
	f := float64(sign)
	s.api += float64(f * c.api)
	s.billed += float64(f * c.billed)
	s.saved += float64(f * c.saved)
	s.billedN += sign * c.hasBilled
	s.savedN += sign * c.hasSaved
	s.byBasis[c.basis] += sign
}

// Ledger is the book, with the calls that wait to be booked again.
type Ledger struct {
	Pending
	calls    map[string]call
	sessions map[string]*session
	onForget func(match func(key string) bool)
}

// New creates an empty ledger. onForget is called with the usage keys of a session that is forgotten.
func New(onForget func(match func(key string) bool)) *Ledger {
	return &Ledger{calls: map[string]call{}, sessions: map[string]*session{}, onForget: onForget}
}

func amount(p *float64) (v float64, has int) {
	if p == nil {
		return 0, 0
	}
	if !jsx.IsFinite(*p) {
		return 0, 1
	}
	return *p, 1
}

// Apply books a call of a session, in place of the older version of the same call (which can belong to another session).
func (l *Ledger) Apply(key, sid string, p Price) {
	if old, ok := l.calls[key]; ok {
		l.sessions[old.sid].add(old, -1)
	}
	c := call{sid: sid, basis: p.Basis}
	if c.basis == "" {
		c.basis = "unpriced"
	}
	c.api, _ = amount(p.Api)
	c.billed, c.hasBilled = amount(p.Billed)
	c.saved, c.hasSaved = amount(p.CacheSaved)
	l.calls[key] = c
	s := l.sessions[sid]
	if s == nil {
		s = &session{byBasis: map[string]int{}}
		l.sessions[sid] = s
	}
	s.add(c, 1)
}

// ForgetSession drops the calls of one session, waiting ones too. A version of them that is read again counts as a new call.
func (l *Ledger) ForgetSession(sid string) {
	if l.sessions[sid] == nil {
		return
	}
	l.onForget(func(key string) bool { return l.calls[key].sid == sid })
	for k, c := range l.calls {
		if c.sid == sid {
			delete(l.calls, k)
		}
	}
	delete(l.sessions, sid)
	l.forget(sid)
}

// Has reports whether the session has booked calls.
func (l *Ledger) Has(sid string) bool { return l.sessions[sid] != nil }

// View is the `cost` of a session: {apiEquivalentUsd, billedUsd, basis, partial}.
func (l *Ledger) View(sid string) map[string]any {
	s := l.sessions[sid]
	if s == nil {
		return map[string]any{"apiEquivalentUsd": 0.0, "billedUsd": nil, "basis": "none", "partial": false}
	}
	basis := "none"
	for _, b := range []string{"billed", "notional", "unpriced"} {
		if s.byBasis[b] > 0 {
			basis = b
			break
		}
	}
	var billed any
	if s.billedN > 0 {
		billed = math.Max(0, s.billed)
	}
	return map[string]any{"apiEquivalentUsd": math.Max(0, s.api), "billedUsd": billed, "basis": basis,
		"partial": s.byBasis["unpriced"] > 0 && basis != "unpriced"}
}

// Spent is the API-equivalent cost of a session, nil when none of its calls has a price.
func (l *Ledger) Spent(sid string) *float64 {
	s := l.sessions[sid]
	if s == nil || s.byBasis["billed"]+s.byBasis["notional"] <= 0 || !jsx.IsFinite(s.api) {
		return nil
	}
	return jsx.Ptr(math.Max(0, s.api))
}

// CacheSaved is what prompt caching saved a session, nil when it is not known for any call.
func (l *Ledger) CacheSaved(sid string) *float64 {
	s := l.sessions[sid]
	if s == nil || s.savedN <= 0 {
		return nil
	}
	return jsx.Ptr(math.Max(0, jsx.RoundTo(s.saved, 1e9)))
}

// Totals are the sums over all sessions.
func (l *Ledger) Totals() (api, billed float64) {
	for _, s := range l.sessions {
		api += math.Max(0, s.api)
		billed += math.Max(0, s.billed)
	}
	return api, billed
}
