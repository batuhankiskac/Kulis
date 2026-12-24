package app

import (
	"math"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"kulis/internal/jsx"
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
		"conflicts": a.x.insights.Conflicts(jsx.NowMs()), "totals": a.totals(), "health": a.healthView(),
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
		"today": today, "limits": a.limitsSummary(a.limitsView())}
}

func (a *App) sessionDetail(q url.Values) any {
	id := q.Get("id")
	if id == "" {
		return nil
	}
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
	a.drawerFacts(id, m)
	return m
}

func (a *App) pricingView(url.Values) any {
	return map[string]any{"updated": a.table.Updated, "providers": a.table.Providers, "models": a.table.ModelsView(),
		"unpriced": a.pricer.UnpricedModels(), "fallback": a.pricingFallback(), "warnings": append([]string{}, a.table.Warnings...), "overridePath": a.userFileLabel("pricing.json")}
}

// userFileLabel is the name the pages show for a file in ~/.config/kulis, nil when it is not in use.
func (a *App) userFileLabel(name string) any {
	if a.src.userFile(name) == "" {
		return nil
	}
	return "~/.config/kulis/" + name
}

func (a *App) modelsView(q url.Values) any {
	w := oneOf(q.Get("window"), "7d", "today", "30d")
	at := jsx.NowMs()
	return map[string]any{"window": w, "rows": a.stats.Compare(w, at), "providers": a.stats.ProviderHealth(w, at)}
}

func (a *App) activityOf(q url.Values) any {
	var days any
	if q.Has("days") {
		days = q.Get("days")
	}
	return a.stats.Activity(days, jsx.NowMs())
}

func (a *App) projectsView(q url.Values) any {
	r := oneOf(q.Get("range"), "7d", "today", "30d", "all")
	return map[string]any{"range": r, "projects": a.stats.Projects(r, jsx.NowMs())}
}

// helpers -----------------------------------------------------------------------------------------------------

func filter(list []*storeSession, keep func(*storeSession) bool) []*storeSession {
	var out []*storeSession
	for _, s := range list {
		if keep(s) {
			out = append(out, s)
		}
	}
	return out
}

// oneOf is v when it is def or one of the others, else def.
func oneOf(v, def string, others ...string) string {
	if slices.Contains(others, v) {
		return v
	}
	return def
}

func parseNum(s string) (float64, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return 0, false
	}
	return f, true
}
