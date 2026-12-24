package app

import (
	"net/url"
	"time"

	"kulis/internal/jsx"
	"kulis/internal/server"
	"kulis/internal/vault"
)

// route is one GET endpoint. The wrapper (App.handler) takes the app lock, and redacts what view returns.
type route struct {
	path string
	// view builds the answer from raw values; nil is a 404, server.BadQuery a 400.
	view func(q url.Values) any
	// before runs first, without the app lock: for reads that can block.
	before func()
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
		{path: "/api/session", view: a.sessionDetail},
		{path: "/api/budget", view: a.budgetView},
		{path: "/api/waiting", view: func(url.Values) any { return a.x.wait.Snapshot(a.store.List(), jsx.NowMs()) }},
		{path: "/api/runs", view: a.runsView},
		{path: "/api/tools", view: func(url.Values) any { return a.x.tools.Snapshot(jsx.NowMs()) }},
		{path: "/api/tests", view: func(url.Values) any { return a.x.tests.Snapshot(jsx.NowMs()) }},
		{path: "/api/waste", view: a.wasteView},
		{path: "/api/trends", view: a.trendsView},
		{path: "/api/today", view: a.todayView},
		{path: "/api/commits", view: a.commitsView},
		{path: "/api/archive", view: a.archiveView},
		{path: "/api/hotspots", view: a.hotspotsView},
		{path: "/api/health", view: func(url.Values) any { return a.healthView() }, before: func() { a.setupFresh(2*time.Second, setupWait) }},
		{path: "/api/models", view: a.modelsView},
		{path: "/api/activity", view: a.activityOf},
		{path: "/api/context", view: func(url.Values) any { return a.ctx.Describe() }},
		{path: "/api/pricing", view: a.pricingView},
		{path: "/api/projects", view: a.projectsView},
		{path: "/api/search", view: a.searchView},
		{path: "/api/replay", view: a.replayView},
		{path: "/api/provider-status", view: func(url.Values) any { return a.src.providerStatus() }},
		{path: "/api/setup", view: a.setupView, before: func() { a.setupFresh(0, setupWait) }},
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

func (a *App) handler(r route) server.Handler {
	return func(q url.Values) (any, error) {
		if r.before != nil {
			r.before()
		}
		if !r.raw {
			a.mu.Lock()
			defer a.mu.Unlock()
		}
		v := r.view(q)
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
