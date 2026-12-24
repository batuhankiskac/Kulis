package app

import (
	"math"
	"sort"

	"kulis/internal/harness"
	"kulis/internal/jsx"
	"kulis/internal/perf"
	"kulis/internal/store"
)

// harnessMeta is a harness's label and colour; one Kulis does not know (an imported history) shows its id.
func harnessMeta(id string) (label, color string) {
	if h, ok := harness.Get(id); ok {
		return h.Label, h.Color
	}
	return id, "#9aa3b2"
}

func num(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

// perfFields are the optional per-session speed/cache/context/error fields.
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

func (a *App) parentModel(s *store.Session, harness string) string {
	if s == nil || s.ParentID == "" {
		return ""
	}
	par := a.store.Get(s.ParentID)
	if par != nil && par.Harness == harness && par.Model != "" {
		return par.Model
	}
	return ""
}

func activityView(list []store.ActivityEntry) []any {
	out := make([]any, len(list))
	for i, e := range list {
		out[i] = map[string]any{"ts": e.Ts, "type": e.Type, "text": e.Text, "key": e.Key}
	}
	return out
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

// sortedSessions returns the store's sessions sorted by a key (stable on the store order).
func sortedSessions(list []*store.Session, less func(a, b *store.Session) bool) []*store.Session {
	out := append([]*store.Session(nil), list...)
	sort.SliceStable(out, func(i, j int) bool { return less(out[i], out[j]) })
	return out
}

type storeSession = store.Session

func (a *App) ctxLookup(model, provider string) *float64 {
	if model == "" {
		return nil
	}
	return a.ctx.Lookup(model, provider)
}
