package app

import (
	"math"
	"sort"

	"kulis/internal/perf"
	"kulis/internal/store"
)

// HARNESS_META of app.js: fallback label/color per harness id.
var harnessMetaTable = map[string][2]string{
	"claude": {"Claude Code", "#f08a5d"},
	"omp":    {"oh-my-pi", "#7aa2ff"},
	"codex":  {"Codex", "#4fe3b0"},
	"vibe":   {"Mistral Vibe", "#ffd166"},
	"agy":    {"Antigravity", "#c58bff"},
}
var harnessMetaOrder = []string{"claude", "omp", "codex", "vibe", "agy"}

func harnessMeta(id string) (label, color string) {
	if m, ok := harnessMetaTable[id]; ok {
		return m[0], m[1]
	}
	return id, "#9aa3b2"
}

func num(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

func fptr(v float64) *float64 { return &v }

func nullStr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func numOrNull(v float64) any {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return nil
	}
	return v
}

func ptrAny[T any](p *T) any {
	if p == nil {
		return nil
	}
	return *p
}

// ---- cost bookkeeping (replace-by-key, idempotent) --------------------------------------------------------

type costRec struct {
	sid        string
	api        float64
	billed     float64
	billedSeen int
	basis      string
}

type sessCost struct {
	api, billed float64
	billedSeen  int
	n           map[string]int
}

func (a *App) sessCost(sid string) *sessCost {
	c := a.costBySession[sid]
	if c == nil {
		c = &sessCost{n: map[string]int{"billed": 0, "notional": 0, "unpriced": 0}}
		a.costBySession[sid] = c
	}
	return c
}

func numP(p *float64) float64 {
	if p == nil {
		return 0
	}
	return num(*p)
}

func (a *App) applyCost(key, sid string, p priceResult) {
	if old, ok := a.costByKey[key]; ok {
		c := a.sessCost(old.sid)
		c.api -= old.api
		c.billed -= old.billed
		c.billedSeen -= old.billedSeen
		c.n[old.basis]--
	}
	rec := costRec{sid: sid, api: numP(p.Api), billed: numP(p.Billed), basis: p.Basis}
	if p.Billed != nil {
		rec.billedSeen = 1
	}
	if rec.basis == "" {
		rec.basis = "unpriced"
	}
	a.costByKey[key] = rec
	c := a.sessCost(sid)
	c.api += rec.api
	c.billed += rec.billed
	c.billedSeen += rec.billedSeen
	c.n[rec.basis]++
}

func (a *App) costView(sid string) map[string]any {
	c := a.costBySession[sid]
	if c == nil {
		return map[string]any{"apiEquivalentUsd": 0.0, "billedUsd": nil, "basis": "none", "partial": false}
	}
	basis := "none"
	switch {
	case c.n["billed"] > 0:
		basis = "billed"
	case c.n["notional"] > 0:
		basis = "notional"
	case c.n["unpriced"] > 0:
		basis = "unpriced"
	}
	var billed any
	if c.billedSeen > 0 {
		billed = math.Max(0, c.billed)
	}
	return map[string]any{
		"apiEquivalentUsd": math.Max(0, c.api), "billedUsd": billed, "basis": basis,
		"partial": c.n["unpriced"] > 0 && (c.n["billed"] > 0 || c.n["notional"] > 0),
	}
}

type cacheRec struct {
	sid   string
	saved *float64
}
type cacheSess struct {
	saved  float64
	priced int
}

func (a *App) applyCache(key, sid string, saved *float64) {
	if old, ok := a.cacheByKey[key]; ok {
		if o := a.cacheBySession[old.sid]; o != nil && old.saved != nil {
			o.saved -= *old.saved
			o.priced--
		}
	}
	a.cacheByKey[key] = cacheRec{sid, saved}
	c := a.cacheBySession[sid]
	if c == nil {
		c = &cacheSess{}
		a.cacheBySession[sid] = c
	}
	if saved != nil {
		c.saved += *saved
		c.priced++
	}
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
			spark[i] = jsRound(float64(e.Tps*10)) / 10
		}
		f["speed"] = map[string]any{
			"tps": last.Tps, "basis": last.Basis, "ttftMs": ptrAny(last.TtftMs), "prefillTps": ptrAny(last.PrefillTps),
			"spark": spark, "ts": last.Ts, "live": p.LiveTps != nil,
		}
	}
	t := s.Tokens
	if ratio := perf.CacheRatio(float64(t.In), float64(t.CacheRead), float64(t.CacheWrite)); ratio != nil {
		var saved any
		if c := a.cacheBySession[s.ID]; c != nil && c.priced > 0 {
			saved = math.Max(0, jsRound(float64(c.saved*1e9))/1e9)
		}
		f["cache"] = map[string]any{"ratio": *ratio, "savedUsd": saved, "basis": "notional"}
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

func jsRound(x float64) float64 { return math.Floor(x + 0.5) }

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
	f["parentId"] = nullStr(s.ParentID)
	f["inferredParent"] = s.InferredParent
	f["project"] = s.Project
	f["cwd"] = cwd
	f["model"] = nullStr(model)
	f["provider"] = nullStr(s.Provider)
	f["title"] = nullStr(s.Title)
	f["startedAt"] = numOrNull(s.StartedAt)
	f["lastActivityAt"] = numOrNull(s.LastActivityAt)
	f["status"] = s.Status
	f["activity"] = activityView(s.Activity)
	f["tokens"] = map[string]any{"in": float64(s.Tokens.In), "out": float64(s.Tokens.Out), "cacheRead": float64(s.Tokens.CacheRead), "cacheWrite": float64(s.Tokens.CacheWrite)}
	f["children"] = children
	f["attention"] = att
	f["cost"] = a.costView(s.ID)
	if pv := s.ProgressView(); pv != nil {
		f["progress"] = pv
	}
	return a.out(f).(map[string]any)
}

func (a *App) totals() map[string]any {
	var sessions, running, waiting int
	var tin, tout, tcr, tcw float64
	for _, s := range a.store.List() {
		sessions++
		if s.Status == "running" {
			running++
		}
		if s.Attention != nil && s.Attention.Kind != "tool-quiet" {
			waiting++
		}
		tin += float64(s.Tokens.In)
		tout += float64(s.Tokens.Out)
		tcr += float64(s.Tokens.CacheRead)
		tcw += float64(s.Tokens.CacheWrite)
	}
	api, billed := 0.0, 0.0
	for _, c := range a.costBySession {
		api += math.Max(0, c.api)
		billed += math.Max(0, c.billed)
	}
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
	return headUnits(a.red.Str(l+" · "+t), 80)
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
