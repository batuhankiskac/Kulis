package app

import (
	"math"
	"net/url"
	"strconv"
	"strings"
	"time"

	"kulis/internal/jsx"
	"kulis/internal/server"
	"kulis/internal/vault"
)

func (a *App) locked(fn func() any) func(url.Values) (any, error) {
	return func(url.Values) (any, error) {
		a.mu.Lock()
		defer a.mu.Unlock()
		return fn(), nil
	}
}

func (a *App) snapshot() any {
	list := a.store.List()
	sessions := make([]any, 0, len(list))
	for _, s := range list {
		sessions = append(sessions, a.sessionView(s))
	}
	return map[string]any{
		"generatedAt": jsx.NowMs(), "demo": a.o.Demo, "ready": a.ready, "sessions": sessions,
		"conflicts": a.out(a.x.insights.Conflicts(jsx.NowMs())), "totals": a.out(a.totals()), "health": a.healthView(),
	}
}

func (a *App) summary() any {
	t := a.totals()
	var attention, active []any
	list := a.store.List()
	attention = []any{}
	for _, s := range sortedSessions(filter(list, func(s *storeSession) bool { return s.Attention != nil && s.Attention.Kind != "tool-quiet" }),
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
	return a.out(map[string]any{"running": t["running"], "waiting": t["waiting"], "attention": attention, "active": active,
		"today": today, "limits": a.limitsSummary(a.limitsView())})
}

func (a *App) sessionDetail(id string) any {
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
	return a.out(m)
}

func (a *App) api() *server.API {
	routes := map[string]func(url.Values) (any, error){
		"/api/pricing": a.locked(func() any {
			fb := a.pricingFallback()
			od := any("~/.config/kulis/pricing.json")
			if a.o.Demo {
				od = nil
			}
			warn := make([]any, len(a.table.Warnings))
			for i, w := range a.table.Warnings {
				warn[i] = w
			}
			return a.out(map[string]any{"updated": a.table.Updated, "providers": a.table.Providers, "models": a.table.ModelsView(),
				"unpriced": a.pricer.UnpricedModels(), "fallback": fb, "warnings": warn, "overridePath": od})
		}),
		"/api/context": a.locked(func() any { return a.out(a.ctx.Describe()) }),
		"/api/summary": a.locked(a.summary),
		"/api/session": func(q url.Values) (any, error) {
			a.mu.Lock()
			defer a.mu.Unlock()
			return a.sessionDetail(q.Get("id")), nil
		},
		"/api/models": func(q url.Values) (any, error) {
			a.mu.Lock()
			defer a.mu.Unlock()
			w, label := "d7", "7d"
			switch q.Get("window") {
			case "today":
				w, label = "today", "today"
			case "30d":
				w, label = "d30", "30d"
			}
			at := jsx.NowMs()
			return a.out(map[string]any{"window": label, "rows": a.stats.Compare(w, at), "providers": a.stats.ProviderHealth(w, at)}), nil
		},
		"/api/activity": func(q url.Values) (any, error) {
			a.mu.Lock()
			defer a.mu.Unlock()
			var days any
			if q.Has("days") {
				days = q.Get("days")
			}
			return a.out(a.stats.Activity(days, jsx.NowMs())), nil
		},
		"/api/projects": func(q url.Values) (any, error) {
			a.mu.Lock()
			defer a.mu.Unlock()
			r := q.Get("range")
			switch r {
			case "today", "7d", "30d", "all":
			default:
				r = "7d"
			}
			return a.out(map[string]any{"range": r, "projects": a.stats.Projects(r, jsx.NowMs())}), nil
		},
	}
	api := &server.API{
		Snapshot: func() any { a.mu.Lock(); defer a.mu.Unlock(); return a.snapshot() },
		Stats:    func() any { a.mu.Lock(); defer a.mu.Unlock(); return a.statsPayload() },
		Health: func() any {
			a.setupFresh(2*time.Second, setupWait) // as app.js; read outside the app lock
			a.mu.Lock()
			defer a.mu.Unlock()
			return a.healthView()
		},
		Routes: routes,
	}
	a.stage2Routes(routes)
	api.RawRoutes = vault.Routes(a.vault, vault.RouteOptions{Reason: a.vaultReason, Writers: a.vaultWriters})
	api.Limits = func() any { a.mu.Lock(); defer a.mu.Unlock(); return a.limitsView() }
	routes["/api/limits"] = a.locked(a.limitsView)
	routes["/api/provider-status"] = a.locked(a.providerStatusView)
	return api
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
