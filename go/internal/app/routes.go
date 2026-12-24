package app

import (
	"math"
	"net/url"
	"strconv"
	"strings"
	"time"

	"kulis/internal/calendar"
	"kulis/internal/jsx"
	"kulis/internal/server"
	"kulis/internal/vault"
)

// viewFunc builds an answer from raw values; nil is a 404, server.BadQuery a 400.
type viewFunc func(q url.Values) any

// route is one GET endpoint. The wrapper (App.handler) takes the app lock, and redacts what view returns.
type route struct {
	path string
	view viewFunc
	// prepare, when there is one, runs first and without the app lock, for reads that can block. It returns the view.
	prepare func(q url.Values) viewFunc
	// raw sends the answer of view as it is, without the lock and the redactor. Only for the vault (see vault.Routes).
	raw bool
}

// routes is every endpoint except /api/events. docs/PROTOCOL.md has a row for each (TestRoutesAreDocumented).
func (a *App) routes() []route {
	list := []route{
		{path: "/api/snapshot", view: a.snapshotView},
		{path: "/api/stats", view: func(url.Values) any { return a.statsPayload() }},
		{path: "/api/limits", view: func(url.Values) any { return a.limitsView() }},
		{path: "/api/summary", view: a.summaryView},
		{path: "/api/session", prepare: a.prepareSession},
		{path: "/api/budget", view: a.budgetView},
		{path: "/api/waiting", view: func(url.Values) any { return a.wait.Snapshot(a.store.List(), jsx.NowMs()) }},
		{path: "/api/runs", view: a.runsView},
		{path: "/api/tools", view: func(url.Values) any { return a.tools.Snapshot(jsx.NowMs()) }},
		{path: "/api/tests", view: func(url.Values) any { return a.tests.Snapshot(jsx.NowMs()) }},
		{path: "/api/waste", view: a.wasteView},
		{path: "/api/trends", view: a.trendsView},
		{path: "/api/today", view: a.todayView},
		{path: "/api/commits", view: a.commitsView},
		{path: "/api/archive", view: a.archiveView},
		{path: "/api/hotspots", view: a.hotspotsView},
		{path: "/api/health", prepare: func(url.Values) viewFunc {
			a.setup.fresh(2*time.Second, setupWait)
			return func(url.Values) any { return a.healthView() }
		}},
		{path: "/api/models", view: a.modelsView},
		{path: "/api/activity", view: a.activityOf},
		{path: "/api/context", view: func(url.Values) any { return a.ctx.Describe() }},
		{path: "/api/pricing", view: a.pricingView},
		{path: "/api/projects", view: a.projectsView},
		{path: "/api/search", view: a.searchView},
		{path: "/api/replay", view: a.replayView},
		{path: "/api/provider-status", view: func(url.Values) any { return a.src.providerStatus() }},
		{path: "/api/setup", prepare: func(url.Values) viewFunc {
			a.setup.fresh(0, setupWait)
			return a.setupView
		}},
	}
	for path, answer := range vault.Routes(a.vault, vault.RouteOptions{Reason: a.vaultReason, Writers: a.vaultWriters}) {
		list = append(list, route{path: path, raw: true, view: func(q url.Values) any {
			res, err := answer(q)
			if err != nil {
				return err
			}
			return (*server.RawResponse)(res)
		}})
	}
	return list
}

// handler takes a.mu.
func (a *App) handler(r route) server.Handler {
	return func(q url.Values) (any, error) {
		view := r.view
		if r.prepare != nil {
			view = r.prepare(q)
		}
		if !r.raw {
			a.mu.Lock()
			defer a.mu.Unlock()
		}
		v := view(q)
		if err, ok := v.(error); ok {
			return nil, err
		}
		if !r.raw {
			v = a.out(v)
		}
		return v, nil
	}
}

func (a *App) api() *server.API {
	api := &server.API{Routes: map[string]server.Handler{}}
	for _, r := range a.routes() {
		api.Routes[r.path] = a.handler(r)
	}
	first := func(path string) func() any {
		return func() any { v, _ := api.Routes[path](nil); return v }
	}
	api.Snapshot, api.Limits = first("/api/snapshot"), first("/api/limits")
	return api
}

// ---- query parameters --------------------------------------------------------------------------------------------

// windowOf is the window a query names, 7 days when it names none.
func windowOf(name string) string {
	w, ok := calendar.ParseWindow(name)
	if !ok {
		w = calendar.Week
	}
	return w.Query()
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

func numArg(v string, def float64) float64 {
	if f, ok := parseNum(v); ok {
		return f
	}
	return def
}
