package app

import "kulis/internal/event"

// The original JS implementation hands the whole first scan to one ingest, so a session is matched against hidden.json with
// everything known about it. Here the scan is streamed, file by file: a session whose folder (or whose parent) is still
// unread would be listed until the file that hides it is reached. While hidden.json is in use, the events of such
// sessions wait here during the first scan. Later scans do the same for sessions that are new in them (R99-C4): the
// file of a child is often read before the one of its parent.

// placeHold keeps the events of sessions that cannot be matched against hidden.json yet.
type placeHold struct {
	placed map[string]bool   // sessions whose folder was read
	parent map[string]string // child -> parent
	held   map[string][]event.Event
	order  []string              // held sessions, in arrival order
	listed func(sid string) bool // nil during the first scan: sessions matched by an earlier scan
}

// known reports whether the folder of the session and of all its ancestors was read, or that it is hidden already.
func (h *placeHold) known(sid string, hidden map[string]bool) bool {
	for depth := 0; depth < 64; depth++ {
		if hidden[sid] {
			return true
		}
		if !h.placed[sid] {
			if h.listed != nil && h.listed(sid) {
				return true
			}
			return false
		}
		p := h.parent[sid]
		if p == "" || p == sid {
			return true
		}
		sid = p
	}
	return true // a parent loop: every folder in it was read
}

// pass returns the events that can go on: held ones whose session is known now first, then those of the batch.
func (h *placeHold) pass(events []event.Event, hidden map[string]bool) []event.Event {
	news := false
	for i := range events {
		ev := &events[i]
		if ev.SessionID == "" {
			continue
		}
		if ev.Cwd != "" && !h.placed[ev.SessionID] {
			h.placed[ev.SessionID] = true
			news = true
		}
		if ev.ParentSessionID != "" {
			h.parent[ev.SessionID] = ev.ParentSessionID
		}
	}
	out := make([]event.Event, 0, len(events))
	if news && len(h.order) > 0 {
		rest := h.order[:0]
		for _, sid := range h.order {
			if h.known(sid, hidden) {
				out = append(out, h.held[sid]...)
				delete(h.held, sid)
			} else {
				rest = append(rest, sid)
			}
		}
		h.order = rest
	}
	for _, ev := range events {
		if ev.SessionID == "" || ev.SessionID == event.PseudoSession || h.known(ev.SessionID, hidden) {
			out = append(out, ev)
			continue
		}
		if _, ok := h.held[ev.SessionID]; !ok {
			h.order = append(h.order, ev.SessionID)
		}
		h.held[ev.SessionID] = append(h.held[ev.SessionID], ev)
	}
	return out
}

func (a *App) holdUnplaced() {
	if a.x.hiddenOn {
		a.x.hold = &placeHold{placed: map[string]bool{}, parent: map[string]string{}, held: map[string][]event.Event{}}
	}
}

// holdNew is holdUnplaced for a scan after the first one. It reports whether a hold was started.
func (a *App) holdNew() bool {
	if a.x.hold != nil || a.closed || !a.ready {
		return false
	}
	a.holdUnplaced()
	if a.x.hold == nil {
		return false
	}
	a.x.hold.listed = func(sid string) bool { return a.store.Get(sid) != nil }
	return true
}

// releaseUnplaced ends the hold: what is still waiting is ingested as one batch.
func (a *App) releaseUnplaced() {
	h := a.x.hold
	if h == nil {
		return
	}
	a.x.hold = nil
	if a.closed {
		return
	}
	var rest []event.Event
	for _, sid := range h.order {
		rest = append(rest, h.held[sid]...)
	}
	a.ingest(rest)
}
