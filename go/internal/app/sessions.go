package app

import (
	"maps"
	"math"
	"net/url"
	"sort"
	"strings"

	"kulis/internal/calendar"
	"kulis/internal/harness"
	"kulis/internal/insights"
	"kulis/internal/jsx"
	"kulis/internal/limits"
	"kulis/internal/perf"
	"kulis/internal/server"
	"kulis/internal/sessionfacts"
	"kulis/internal/store"
)

func (a *App) snapshotView(url.Values) any {
	list := a.store.List()
	sessions := make([]any, 0, len(list))
	for _, s := range list {
		sessions = append(sessions, a.sessionView(s))
	}
	return map[string]any{
		"generatedAt": jsx.NowMs(), "demo": a.o.Demo, "ready": a.ready, "sessions": sessions,
		"conflicts": a.insights.Conflicts(jsx.NowMs()), "totals": a.totals(), "health": a.healthView(),
	}
}

func (a *App) summaryView(url.Values) any {
	t := a.totals()
	var attention, active []any
	list := a.store.List()
	attention = []any{}
	for _, s := range sortedSessions(filter(list, func(s *storeSession) bool { return s.Attention != nil && store.NeedsHuman(s.Attention.Kind) }),
		func(p, q *storeSession) bool { return p.Attention.Since < q.Attention.Since }) {
		attention = append(attention, map[string]any{"id": s.ID, "label": a.label(s.ID), "kind": s.Attention.Kind})
	}
	active = []any{}
	run := sortedSessions(filter(list, func(s *storeSession) bool { return s.Status == "running" }),
		func(p, q *storeSession) bool { return num(p.LastActivityAt) > num(q.LastActivityAt) })
	for i, s := range run {
		if i >= 12 {
			break
		}
		var kind any
		if s.Attention != nil {
			kind = s.Attention.Kind
		}
		active = append(active, map[string]any{"id": s.ID, "harness": s.Harness, "label": a.label(s.ID), "status": s.Status, "kind": kind})
	}
	today := map[string]any{}
	if w, ok := a.statsNow()["windows"].(map[string]any); ok {
		if td, ok := w["today"].(map[string]any); ok {
			today["apiEquivalentUsd"] = td["apiEquivalentUsd"]
			today["billedUsd"] = td["billedUsd"]
			if tk, ok := td["tokens"].(map[string]any); ok {
				today["tokens"] = tk["total"]
			}
		}
	}
	return map[string]any{"running": t["running"], "waiting": t["waiting"], "attention": attention, "active": active,
		"today": today, "limits": limits.SummarizeLimits(a.limitsView())}
}

// prepareSession prepares /api/session: whether a file is a private note is asked before the answer is built.
// Takes a.mu.
func (a *App) prepareSession(q url.Values) viewFunc {
	id := q.Get("id")
	if id == "" {
		return func(url.Values) any { return nil }
	}
	files := a.drawerFiles(id)
	return func(url.Values) any { return a.sessionDetail(id, files) }
}

func (a *App) sessionDetail(id string, files map[string]any) any {
	d := a.store.Detail(id)
	if d == nil {
		return nil
	}
	tl := make([]any, len(d.Timeline))
	for i, e := range d.Timeline {
		tl[i] = map[string]any{"ts": e.Ts, "type": e.Type, "text": e.Text, "key": e.Key}
	}
	var pt any
	if d.PendingTool != nil {
		pt = map[string]any{"name": d.PendingTool.Name, "since": d.PendingTool.Since, "started": d.PendingTool.Started}
	}
	var errs any = map[string]any{"count": 0, "recent": []any{}}
	if p := a.store.PerfOf(id); p != nil {
		errs = p.Errors
	}
	m := map[string]any{"id": d.ID, "timeline": tl, "pendingTool": pt, "exited": d.Exited, "usage": a.usage.List(id), "errors": errs}
	a.try("session drawer", func() {
		m["stuckLast"] = nil
		if ls := a.insights.LastStuck(id, math.NaN()); ls != nil {
			m["stuckLast"] = ls
		}
	})
	maps.Copy(m, files)
	return m
}

const drawerFilesMax = 40

// drawerFiles are the files that a session and its subagents edited, and the vault notes among them. Takes a.mu, but
// not while it waits for the vault.
func (a *App) drawerFiles(id string) (f map[string]any) {
	f = map[string]any{}
	defer a.guard("session drawer")
	merged, ok := a.editedFiles(id)
	if !ok {
		return f
	}
	notes, unnamed := a.vaultNotes(merged.Files)
	files := []any{}
	for i, x := range merged.Files {
		if unnamed[i] {
			continue
		}
		if len(files) < drawerFilesMax {
			files = append(files, map[string]any{"path": a.red.Path(x.Path), "edits": x.Edits, "sub": x.Sub, "lastTs": x.LastTs})
		}
	}
	f["vaultNotes"] = notes
	f["files"] = files
	f["filesMore"] = len(merged.Files) - len(files) + merged.Dropped
	return f
}

// editedFiles collects them, with their real paths; false for an unknown session. Takes a.mu.
func (a *App) editedFiles(id string) (sessionfacts.Merged, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.store.Get(id) == nil {
		return sessionfacts.Merged{}, false
	}
	kids := sessionfacts.Descendants(id, func(x string) []string {
		if s := a.store.Get(x); s != nil {
			return s.Children
		}
		return nil
	}, sessionfacts.DefaultMaxDescendants)
	subs := make([]insights.FileList, 0, len(kids))
	for _, k := range kids {
		subs = append(subs, a.insights.Files(k))
	}
	return sessionfacts.MergeFiles(a.insights.Files(id), subs), true
}

func (a *App) sessionView(s *store.Session) map[string]any {
	f := map[string]any{}
	a.perfFields(s, f)
	a.insightFields(s.ID, f)
	model := s.Model
	if model == "" {
		model = a.parentModel(s, s.Harness)
	}
	var cwd any
	if s.Cwd != "" {
		cwd = a.red.Path(s.Cwd)
	}
	children := make([]any, len(s.Children))
	for i, c := range s.Children {
		children[i] = c
	}
	var att any
	if s.Attention != nil {
		m := map[string]any{"kind": s.Attention.Kind, "since": s.Attention.Since}
		if s.Attention.Tool != "" {
			m["tool"] = s.Attention.Tool
		}
		att = m
	}
	f["id"] = s.ID
	f["harness"] = s.Harness
	f["parentId"] = jsx.StrOrNull(s.ParentID)
	f["inferredParent"] = s.InferredParent
	f["project"] = s.Project
	f["cwd"] = cwd
	f["model"] = jsx.StrOrNull(model)
	f["provider"] = jsx.StrOrNull(s.Provider)
	f["title"] = jsx.StrOrNull(s.Title)
	f["startedAt"] = jsx.NumOrNull(s.StartedAt)
	f["lastActivityAt"] = jsx.NumOrNull(s.LastActivityAt)
	f["status"] = s.Status
	f["activity"] = activityView(s.Activity)
	f["tokens"] = map[string]any{"in": float64(s.Tokens.In), "out": float64(s.Tokens.Out), "cacheRead": float64(s.Tokens.CacheRead), "cacheWrite": float64(s.Tokens.CacheWrite)}
	f["children"] = children
	f["attention"] = att
	f["cost"] = a.costs.View(s.ID)
	if pv := s.ProgressView(); pv != nil {
		f["progress"] = pv
	}
	return f
}

func (a *App) perfFields(s *store.Session, f map[string]any) {
	p := a.store.PerfOf(s.ID)
	if p == nil {
		return
	}
	if n := len(p.Ring); n > 0 {
		last := p.Ring[n-1]
		spark := make([]any, n)
		for i, e := range p.Ring {
			spark[i] = jsx.RoundTo(e.Tps, 10)
		}
		f["speed"] = map[string]any{
			"tps": last.Tps, "basis": last.Basis, "ttftMs": jsx.PtrOrNull(last.TtftMs), "prefillTps": jsx.PtrOrNull(last.PrefillTps),
			"spark": spark, "ts": last.Ts, "live": p.LiveTps != nil,
		}
	}
	t := s.Tokens
	if ratio := perf.CacheRatio(float64(t.In), float64(t.CacheRead), float64(t.CacheWrite)); ratio != nil {
		f["cache"] = map[string]any{"ratio": *ratio, "savedUsd": jsx.PtrOrNull(a.costs.CacheSaved(s.ID)), "basis": "notional"}
	}
	if lp := p.LastPrompt; lp != nil {
		model, provider := s.Model, s.Provider
		if lp.Model != nil {
			model = *lp.Model
		}
		if lp.Provider != nil {
			provider = *lp.Provider
		}
		win := a.ctxLookup(model, provider)
		if win != nil && float64(lp.Tokens) > *win {
			win = nil
		}
		f["ctx"] = perf.ContextFill(float64(lp.Tokens), win)
	}
	if p.Errors.Count > 0 {
		f["errors"] = p.Errors
	}
}

func (a *App) insightFields(id string, f map[string]any) {
	defer a.guard("insights")
	if c := a.insights.BySession(id, math.NaN()); len(c) > 0 {
		f["conflicts"] = c
	}
	if st := a.insights.Stuck(id, math.NaN()); st != nil {
		f["stuck"] = map[string]any{"reason": st.Reason, "since": st.Since}
	}
}

// sentView is sessionView for a view that is sent to the clients: refreshInsightFlags compares with it.
func (a *App) sentView(s *store.Session) map[string]any {
	v := a.sessionView(s)
	if sig := flagSig(v); sig != "" {
		a.flagMemo[s.ID] = sig
	} else {
		delete(a.flagMemo, s.ID)
	}
	return v
}

// flagSig is the insight fields of a session view, "" when it has none.
func flagSig(v map[string]any) string {
	c, st := v["conflicts"], v["stuck"]
	if c == nil && st == nil {
		return ""
	}
	return jsonStr([]any{c, st})
}

// refreshInsightFlags sends the sessions again whose insight fields are not what was sent last: they also change with the
// clock and with the index of the vault.
func (a *App) refreshInsightFlags() {
	defer a.guard("insights")
	for _, s := range a.store.List() {
		f := map[string]any{}
		a.insightFields(s.ID, f)
		if flagSig(f) != a.flagMemo[s.ID] {
			a.dirty[s.ID] = struct{}{}
		}
	}
	a.flushDirty()
}

func activityView(list []store.ActivityEntry) []any {
	out := make([]any, len(list))
	for i, e := range list {
		out[i] = map[string]any{"ts": e.Ts, "type": e.Type, "text": e.Text, "key": e.Key}
	}
	return out
}

func (a *App) totals() map[string]any {
	var sessions, running, waiting int
	var tin, tout, tcr, tcw float64
	for _, s := range a.store.List() {
		sessions++
		if s.Status == "running" {
			running++
		}
		if s.Attention != nil && store.NeedsHuman(s.Attention.Kind) {
			waiting++
		}
		tin += float64(s.Tokens.In)
		tout += float64(s.Tokens.Out)
		tcr += float64(s.Tokens.CacheRead)
		tcw += float64(s.Tokens.CacheWrite)
	}
	api, billed := a.costs.Totals()
	return map[string]any{
		"sessions": sessions, "running": running, "waiting": waiting,
		"tokens":           map[string]any{"in": tin, "out": tout, "cacheRead": tcr, "cacheWrite": tcw},
		"apiEquivalentUsd": api, "billedUsd": billed,
	}
}

func (a *App) label(id string) string {
	s := a.store.Get(id)
	if s == nil {
		return a.red.Str(id)
	}
	l, _ := harnessMeta(s.Harness)
	t := s.Title
	if t == "" {
		t = s.Project
	}
	if t == "" {
		t = "session"
	}
	return jsx.Head(a.red.Str(l+" · "+t), 80)
}

// harnessMeta is a harness's label and colour; one Kulis does not know (an imported history) shows its id.
func harnessMeta(id string) (label, color string) {
	if h, ok := harness.Get(id); ok {
		return h.Label, h.Color
	}
	return id, "#9aa3b2"
}

func (a *App) ctxLookup(model, provider string) *float64 {
	if model == "" {
		return nil
	}
	return a.ctx.Lookup(model, provider)
}

type storeSession = store.Session

func sortedSessions(list []*store.Session, less func(a, b *store.Session) bool) []*store.Session {
	out := append([]*store.Session(nil), list...)
	sort.SliceStable(out, func(i, j int) bool { return less(out[i], out[j]) })
	return out
}

func filter(list []*storeSession, keep func(*storeSession) bool) []*storeSession {
	var out []*storeSession
	for _, s := range list {
		if keep(s) {
			out = append(out, s)
		}
	}
	return out
}

const searchTextMax = 400 // = the clip length of package search

func (a *App) searchView(q url.Values) any {
	text := strings.TrimSpace(q.Get("q"))
	if n := jsx.Len(text); n < 2 || n > 200 {
		return server.BadQuery
	}
	lim := 50
	if f, ok := parseNum(q.Get("limit")); ok {
		lim = int(math.Min(50, math.Max(1, math.Floor(f))))
	}
	return a.search.Query(text, lim, 150)
}

func (a *App) replayView(q url.Values) any {
	t := jsx.NowMs()
	b := math.Min(numArg(q.Get("to"), t), t)
	from := math.Max(numArg(q.Get("from"), b-calendar.DayMs), b-calendar.DayMs)
	if from > b {
		from = b
	}
	st := math.Floor(numArg(q.Get("step"), 60000))
	st = math.Max(math.Max(5000, st), math.Ceil((b-from)/720))
	return map[string]any{"from": from, "to": b, "step": st, "frames": a.insights.Replay(from, b, st)}
}
