package app

import (
	"cmp"
	"math"
	"sort"

	"kulis/internal/event"
	"kulis/internal/insights"
	"kulis/internal/search"
	"kulis/internal/stats"
	"kulis/internal/store"
	"kulis/internal/testhealth"
)

// receive takes in what a scan or the demo has read. Takes a.mu.
func (a *App) receive(evs []event.Event) {
	a.ifOpen(func() { a.ingest(evs) })
}

func (a *App) ingest(events []event.Event) {
	if len(events) == 0 {
		return
	}
	events, newly := a.hide.Pass(events)
	for _, id := range newly {
		a.dropSession(id)
	}
	kept := events[:0:0]
	for _, ev := range events {
		if ev.SessionID != event.PseudoSession {
			kept = append(kept, ev)
		}
	}
	if len(kept) == 0 {
		return
	}
	places := a.placesBefore(kept)
	changed := a.store.Apply(kept)
	for id := range changed {
		a.dirty[id] = struct{}{}
	}
	for sid, p := range places {
		if s := a.store.Get(sid); s != nil && s.Model != p.model {
			for _, c := range s.Children { // one without a model of its own shows this one
				if cs := a.store.Get(c); cs != nil && cs.Model == "" {
					a.dirty[c] = struct{}{}
				}
			}
		}
	}
	touched := map[string]bool{}
	at := make([]place, len(kept))          // where the session was at each event
	stuck := map[int]*insights.StuckState{} // as it was when the call was made, not at the end of the batch
	for i := range kept {
		if kept[i].Type != "limits" {
			at[i] = places.follow(&kept[i])
			a.observeEvent(&kept[i], at[i].cwd, touched)
		}
		if kept[i].Type == "usage" {
			if x := a.insights.Stuck(kept[i].SessionID, kept[i].Ts); x != nil {
				stuck[i] = x
			}
		}
	}
	for id := range touched {
		a.dirty[id] = struct{}{}
	}
	for i := range kept {
		ev := &kept[i]
		if ev.Type == "limits" {
			a.observeLimitsEvent(*ev)
			continue
		}
		if ev.Type != "usage" || ev.Tokens == nil {
			continue
		}
		u := *ev
		u.Cwd, u.Branch = at[i].cwd, at[i].branch
		a.applyUsageEvent(u, stuck[i])
	}
	a.retryNoModel()
	// Tie-breaks in the stats depend on the order sessions were first upserted: follow the batch's event order, then
	// any remaining ids sorted.
	// sessions were first upserted, so follow the batch's event order, then any remaining ids sorted.
	order := make([]string, 0, len(changed))
	seen := make(map[string]bool, len(changed))
	addID := func(id string) {
		if _, ok := changed[id]; ok && !seen[id] {
			seen[id] = true
			order = append(order, id)
		}
	}
	for i := range kept {
		addID(kept[i].ParentSessionID)
		addID(kept[i].SessionID)
	}
	var rest []string
	for id := range changed {
		if !seen[id] {
			rest = append(rest, id)
		}
	}
	sort.Strings(rest)
	a.noteSessions(append(order, rest...))
	a.flushDirty()
}

// noteSessions passes changed sessions on to the parts that keep their own copy of the parent link and the times.
func (a *App) noteSessions(ids []string) {
	for _, id := range ids {
		s := a.store.Get(id)
		if s == nil {
			continue
		}
		a.insights.NoteParent(id, s.ParentID)
		proj := s.Project
		a.stats.UpsertSession(stats.SessionInfo{ID: s.ID, Harness: s.Harness, ParentID: s.ParentID, StartedAt: s.StartedAt, LastActivityAt: s.LastActivityAt, Project: &proj})
	}
}

// place is the folder and branch a session worked in at some point of its transcript ("" = not known), and its model
// before the batch.
type place struct{ cwd, branch, model string }

type places map[string]place

// placesBefore returns where the sessions of a batch were before it. Usage belongs to the folder and branch at its own
// point of the transcript: with the session's latest ones, a start (which reads a transcript in one batch) would move
// all earlier usage of a session to the branch it ended on. A session without a known place gets the first one that the
// batch names, for the usage before it.
func (a *App) placesBefore(events []event.Event) places {
	ps := places{}
	for i := range events {
		ev := &events[i]
		p, ok := ps[ev.SessionID]
		if !ok {
			p.branch, _ = a.branchHints.Get(ev.SessionID)
			if s := a.store.Get(ev.SessionID); s != nil {
				p.cwd, p.model = s.Cwd, s.Model
			}
		}
		if p.cwd == "" {
			p.cwd = ev.Cwd
		}
		if p.branch == "" {
			p.branch = ev.Branch
		}
		ps[ev.SessionID] = p
	}
	return ps
}

// follow moves on to ev and returns the place of its session there.
func (ps places) follow(ev *event.Event) place {
	p := ps[ev.SessionID]
	if ev.Cwd != "" {
		p.cwd = ev.Cwd
	}
	if ev.Branch != "" {
		p.branch = ev.Branch
	}
	ps[ev.SessionID] = p
	return p
}

// observeEvent passes one event on. cwd is the folder its session was in at that point (see places.follow).
func (a *App) observeEvent(ev *event.Event, cwd string, touched map[string]bool) {
	defer a.guard("events")
	if ev.Branch != "" {
		a.branchHints.Set(ev.SessionID, ev.Branch)
		a.branchHints.Trim(maxBranchHints)
	}
	s := a.store.Get(ev.SessionID)
	var meta *insights.Meta
	project, harness := "", ev.Harness
	if s != nil {
		meta = &insights.Meta{Harness: s.Harness, ParentID: s.ParentID}
		project, harness = s.Project, s.Harness
		if cwd != s.Cwd {
			project = cmp.Or(store.ProjectName(cwd), project)
		}
	}
	a.insights.Observe(ev, meta)
	a.search.Index(ev, search.Meta{Harness: ev.Harness, Project: project})
	a.runs.Observe(ev)
	if !(a.hide.Active() && (s == nil || s.Cwd == "")) {
		a.tools.Observe(ev)
	}
	a.tests.Observe(ev, testhealth.Meta{Project: project, Harness: harness})
	switch ev.Type {
	case "tool", "tool_error", "exit", "end":
		touched[ev.SessionID] = true
		if ev.Tool != nil && len(ev.Tool.Files) > 0 {
			for _, p := range a.insights.Peers(ev.SessionID, math.NaN()) {
				touched[p] = true
			}
		}
	}
}

func (a *App) flushDirty() {
	if len(a.dirty) == 0 {
		return
	}
	var sessions []map[string]any
	ids := make([]string, 0, len(a.dirty))
	for id := range a.dirty {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if s := a.store.Get(id); s != nil {
			if a.ready { // nothing is sent before that: the first scan would build every view many times
				sessions = append(sessions, a.sessionView(s))
			}
			a.noteArchive(s)
		}
	}
	a.dirty = map[string]struct{}{}
	if len(sessions) > 0 && a.ready {
		a.emitPatch(sessions)
	}
}

// sessionForgetter is a part that keeps something about single sessions.
type sessionForgetter interface{ ForgetSession(id string) }

// sessionParts lists every part with a memory of single sessions; one that is not here would go on naming a hidden
// session (TestDroppedSessionLeavesNoTrace). Each tells itself, cheaply, whether it knows the session: most sessions of a
// hidden project were never listed or counted.
func (a *App) sessionParts() []sessionForgetter {
	return []sessionForgetter{a.stats, a.store, a.usage, a.costs, a.limits, a.prices, a.hide, a.insights, a.search, a.runs, a.tools,
		a.tests, a.waste, a.wait, a.feed, a.archive}
}

// dropSession takes a session out of every part and view: one that is hidden after all, or a start that is over.
func (a *App) dropSession(id string) {
	known := a.store.Get(id) != nil
	for _, p := range a.perSession {
		a.forget(p, id)
	}
	delete(a.dirty, id)
	delete(a.flagMemo, id)
	delete(a.projectBySid, id)
	a.branchHints.Delete(id)
	a.statsMemo = nil
	// During the first scan too when it was listed: a client that connected meanwhile shows it already, and the full
	// list sent at the end only adds sessions.
	if a.ready || known {
		a.emitPatch(nil, id)
	}
}

// forget: a part that fails must not keep the others from forgetting the session, nor the clients from being told.
func (a *App) forget(p sessionForgetter, id string) {
	defer a.guard(p)
	p.ForgetSession(id)
}
