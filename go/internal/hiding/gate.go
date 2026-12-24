// Package hiding is the gate in front of the hidden projects of hidden.json (parsed and matched by package hidden): from
// the config to the events that may pass and the saved state that may be loaded or written.
//
// Contract: it filters before anything is counted. A session that is found to be hidden later (its folder or its parent is
// read late) is reported by Pass, and the caller drops it everywhere. Only sums without a name (the limits ledger, the
// error counts) keep what such a session added before. Whatever cannot be decided is hidden (fail closed).
//
// Not safe for concurrent use (the app serialises ingest).
package hiding

import (
	"maps"
	"slices"

	"kulis/internal/event"
	"kulis/internal/hidden"
	"kulis/internal/project"
	"kulis/internal/store"
)

// Options of New.
type Options struct {
	Config   hidden.LoadResult // the zero value hides nothing
	Home     string
	Resolver *project.Resolver
	Store    *store.Store
	// Settled gets the sessions whose parent was settled because a hidden session needed its children.
	Settled func(ids []string)
}

// Gate decides what is hidden. The embedded filter answers for single names and folders.
type Gate struct {
	*hidden.Filter
	warnings       []string
	home, realHome string // realHome: with its symbolic links resolved
	resolver       *project.Resolver
	store          *store.Store
	settled        func(ids []string)

	links    []string // paths of hidden.json whose links are still to be followed
	folders  map[string]bool
	sessions map[string]bool
	hold     *placeHold // only during a scan
}

// New builds the gate of a config.
func New(o Options) *Gate {
	g := &Gate{Filter: hidden.NewFilter(o.Config.Config), warnings: o.Config.Warnings, home: o.Home, resolver: o.Resolver, store: o.Store,
		settled: o.Settled, links: slices.Clone(o.Config.Config.Paths), folders: map[string]bool{}, sessions: map[string]bool{}}
	if g.Active() {
		g.followLinks()
		g.realHome, _ = g.resolver.RealPath(g.home)
	}
	return g
}

// Active reports whether anything is hidden. Only for parts that need more memory then: the gate itself lets everything
// pass when nothing is.
func (g *Gate) Active() bool { return g.HiddenCount > 0 }

// Has reports whether a session was found to be hidden.
func (g *Gate) Has(sid string) bool { return g.sessions[sid] }

// Health is the `hidden` block of /api/health: a count and the warnings, no names.
func (g *Gate) Health() map[string]any {
	w := []any{}
	for _, s := range g.warnings[:min(len(g.warnings), 10)] {
		w = append(w, s)
	}
	return map[string]any{"configured": g.HiddenCount, "warnings": w}
}

// Pass returns the events that may go on, and the sessions that have just been found to be hidden: they may have been
// listed before. During a scan, events of sessions that cannot be matched yet are held back until EndScan.
func (g *Gate) Pass(events []event.Event) (visible []event.Event, hide []string) {
	if !g.Active() {
		return events, nil
	}
	if g.hold != nil {
		events = g.hold.pass(events, g.sessions)
	}
	return g.filter(events)
}

// BeginScan starts to hold back sessions that cannot be matched yet; in a scan after the first one, only those that
// are not listed.
func (g *Gate) BeginScan(first bool) {
	if !g.Active() || g.hold != nil {
		return
	}
	g.hold = &placeHold{placed: map[string]bool{}, parent: map[string]string{}, held: map[string][]event.Event{}}
	if !first {
		g.hold.listed = func(sid string) bool { return g.store.Get(sid) != nil }
	}
}

// EndScan ends the hold and returns what is still waiting, to be ingested as one batch.
func (g *Gate) EndScan() []event.Event {
	h := g.hold
	if h == nil {
		return nil
	}
	g.hold = nil
	var rest []event.Event
	for _, sid := range h.order {
		rest = append(rest, h.held[sid]...)
	}
	return rest
}

// ForgetSession drops the events of a session that is gone from the hold. A hidden session stays known as hidden.
func (g *Gate) ForgetSession(sid string) {
	if h := g.hold; h != nil && h.held[sid] != nil {
		delete(h.held, sid)
		h.order = slices.DeleteFunc(h.order, func(s string) bool { return s == sid })
	}
}

// Scrub takes the hidden projects out of a section of the saved history, when it is loaded (hidden.json is often written
// after Kulis has run for a while) and when it is saved. A section that carries names needs a case here.
func (g *Gate) Scrub(section string, v any) any {
	if !g.Active() || v == nil {
		return v
	}
	switch section {
	case "stats":
		return hidden.FilterArchivedStats(v, g.Filter)
	case "sessions":
		return hidden.FilterSessionArchive(v, g.Filter)
	}
	return v
}

// filter leaves out the events of hidden sessions. A hidden session takes its children along.
func (g *Gate) filter(events []event.Event) ([]event.Event, []string) {
	var newly, queue []string
	mark := func(sid string) {
		if sid == "" || g.sessions[sid] {
			return
		}
		g.sessions[sid] = true
		newly = append(newly, sid)
		queue = append(queue, sid)
	}
	for i := range events {
		ev := &events[i]
		if ev.SessionID == "" {
			continue
		}
		if g.cwdIsHidden(ev.Cwd) {
			mark(ev.SessionID)
		} else if ev.ParentSessionID != "" && g.sessions[ev.ParentSessionID] {
			mark(ev.SessionID)
		} else if k := g.store.Get(ev.SessionID); k != nil && (g.cwdIsHidden(k.Cwd) || (k.ParentID != "" && g.sessions[k.ParentID])) {
			mark(ev.SessionID)
		}
	}
	for qi := 0; qi < len(queue) && qi < 2000; qi++ {
		sid := queue[qi]
		if g.store.Get(sid) != nil {
			g.settled(slices.Sorted(maps.Keys(g.store.SettleAdoption()))) // its children must be known before it goes
		}
		if k := g.store.Get(sid); k != nil {
			for _, c := range k.Children {
				mark(c)
			}
		}
		for _, c := range g.store.ParkedChildren(sid) {
			mark(c)
		}
		for i := range events {
			if events[i].ParentSessionID == sid {
				mark(events[i].SessionID)
			}
		}
	}
	out := events[:0:0]
	for _, ev := range events {
		if ev.SessionID != "" && g.sessions[ev.SessionID] {
			continue
		}
		out = append(out, ev)
	}
	return out, newly
}
