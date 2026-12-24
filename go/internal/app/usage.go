package app

import (
	"math"
	"net/url"
	"sort"

	"kulis/internal/budget"
	"kulis/internal/costs"
	"kulis/internal/event"
	"kulis/internal/insights"
	"kulis/internal/jsx"
	"kulis/internal/perf"
	"kulis/internal/pricing"
	"kulis/internal/sessusage"
	"kulis/internal/stats"
	"kulis/internal/store"
	"kulis/internal/trends"
	"kulis/internal/waste"
)

// modelOf is the model of a call: its own, else its session's, else that of the session that started it.
func (a *App) modelOf(ev *event.Event, s *store.Session) string {
	switch {
	case ev.Model != "":
		return ev.Model
	case s != nil && s.Model != "":
		return s.Model
	}
	return a.parentModel(s, ev.Harness)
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

// retryNoModel counts the calls again whose model has become known.
func (a *App) retryNoModel() {
	for _, ev := range a.costs.List(costs.NoModel) {
		if s := a.store.Get(ev.SessionID); s != nil && a.modelOf(&ev, s) != "" {
			a.applyUsageEvent(ev, nil)
		}
	}
}

// applyUsageEvent counts one call. stuck is the stuck state of its session at that time; a call that is applied again
// (late model or price) keeps the state it was first counted with.
func (a *App) applyUsageEvent(ev event.Event, stuck *insights.StuckState) {
	if ev.Key != "" {
		if owner := a.store.UsageOwner(ev.Key); owner != "" && owner != ev.SessionID {
			return
		}
		if kept, ok := a.store.UsageTs(ev.Key); ok && !math.IsNaN(kept) && ev.ValidTs() {
			if a.store.ClampTs(ev.Ts, ev.SessionID) < kept {
				return
			}
		}
	}
	s := a.store.Get(ev.SessionID)
	model := a.modelOf(&ev, s)
	provider := ev.Provider
	if provider == "" && s != nil {
		provider = s.Provider
	}
	pr := a.pricer.Price(pricing.Usage{Key: ev.Key, Model: model, Provider: provider, Tokens: ev.Tokens, ReportedCost: ev.ReportedCost})
	saved := perf.CacheSavingsUsd(float64(ev.Tokens.CacheRead), a.pricer.Rates(model, provider))
	a.costs.Apply(ev.Key, ev.SessionID, costs.Price{Api: pr.ApiEquivalentUsd, Billed: pr.BilledUsd, Basis: pr.Basis, CacheSaved: saved})
	switch {
	case model == "" && s != nil && s.ParentID != "":
		a.costs.Wait(costs.NoModel, ev)
	case model != "" && pr.Basis == "unpriced" && a.net.openrouter != nil:
		a.costs.Wait(costs.NoPrice, ev)
	default:
		a.costs.Done(ev.Key)
	}
	a.notePriced(ev.SessionID, model, provider, pr)
	a.usage.Record(sessusage.Rec{Key: ev.Key, Sid: ev.SessionID, Ts: ev.Ts, Model: model, Provider: provider, Tokens: ev.Tokens,
		ApiEquivalentUsd: pr.ApiEquivalentUsd, BilledUsd: pr.BilledUsd, Basis: pr.Basis, DurationMs: ev.DurationMs, TtftMs: ev.TtftMs})
	project := ""
	if s != nil {
		project = s.Project
	}
	proj := a.projectOfUsage(&ev, s)
	u := stats.Usage{Key: ev.Key, Ts: ev.Ts, Harness: ev.Harness, Provider: provider, Model: model, Project: project,
		SessionID: ev.SessionID, Tokens: *ev.Tokens, ApiEquivalentUsd: pr.ApiEquivalentUsd, BilledUsd: pr.BilledUsd, DurationMs: ev.DurationMs,
		TtftMs: ev.TtftMs, SpeedBasis: ev.SpeedBasis, StopReason: ev.StopReason, ErrorStatus: ev.ErrorStatus,
		ErrorText: ev.ErrorText, CacheSavedUsd: saved}
	if proj != nil {
		u.Project = proj.Name
		u.ProjectKey, u.ProjectName = proj.Key, proj.Name
		if b, ok := a.branchOfUsage(&ev, proj); ok {
			u.Branch = b
		}
	}
	a.stats.AddUsage(u)
	a.noteUsageLimits(ev, provider, pr.ApiEquivalentUsd)
	a.try("waste", func() {
		o := waste.Obs{Key: ev.Key, Sid: ev.SessionID, Ts: ev.Ts, Harness: ev.Harness, Model: model, Provider: provider,
			Project: u.Project, Tokens: ev.Tokens, ApiEquivalentUsd: pr.ApiEquivalentUsd, BilledUsd: pr.BilledUsd, Basis: pr.Basis,
			StopReason: ev.StopReason, ErrorStatus: ev.ErrorStatus, ErrorText: ev.ErrorText, Stuck: stuck != nil}
		if !a.waste.Amend(o) {
			a.waste.Observe(o)
		}
	})
	a.dirty[ev.SessionID] = struct{}{}
}

func (a *App) statsNow() map[string]any {
	t := jsx.NowMs()
	if a.statsMemo == nil || t-a.statsMemoAt > 2000 {
		a.statsMemo, a.statsMemoAt = a.stats.Compute(t), t
	}
	return a.statsMemo
}

func (a *App) statsPayload() map[string]any {
	sv := a.statsNow()
	m := make(map[string]any, len(sv)+2)
	for k, v := range sv {
		m[k] = v
	}
	m["fallbackPriced"] = a.fallbackPricedView()
	m["generatedAt"] = jsx.NowMs()
	return m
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

func (a *App) trendsView(url.Values) any {
	at := jsx.NowMs()
	return trends.Build(a.stats.Daily(60.0, at), trends.Options{At: at, SeriesDays: 30.0})
}

func (a *App) wasteView(url.Values) any {
	now := jsx.NowMs()
	snap := a.waste.Snapshot(now)
	snap["stuck"] = a.stuckNow(now)
	return snap
}

// stuckNow is the `stuck` block of the waste report: the sessions that are stuck now, the latest first.
func (a *App) stuckNow(now float64) (out map[string]any) {
	out = map[string]any{"active": 0, "reasons": map[string]any{}, "sessions": []any{}}
	defer a.guard("stuck sessions")
	type st struct {
		id, reason string
		since      float64
		cost       any
	}
	var list []st
	reasons := map[string]int{insights.ReasonRepeat: 0, insights.ReasonError: 0, insights.ReasonBurn: 0}
	for _, s := range a.store.List() {
		if x := a.insights.Stuck(s.ID, now); x != nil {
			reasons[x.Reason]++
			list = append(list, st{s.ID, x.Reason, x.Since, a.costs.View(s.ID)["apiEquivalentUsd"]})
		}
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].since > list[j].since })
	ss := []any{}
	for _, x := range list[:min(len(list), 50)] {
		ss = append(ss, map[string]any{"id": x.id, "reason": x.reason, "since": x.since, "cost": x.cost})
	}
	return map[string]any{"active": len(list), "reasons": reasons, "sessions": ss}
}

func (a *App) budgetNow() map[string]any {
	sv := a.statsNow()
	var rows any = []any{}
	a.try("projects", func() {
		if r := a.stats.Projects("30d", jsx.NowMs()); r != nil {
			rows = r
		}
	})
	return budget.Evaluate(budget.EvalOptions{Config: a.budgetCfg.Config, Windows: sv["windows"], Projects: rows, Now: jsx.NowMs()})
}

func (a *App) budgetView(url.Values) any {
	ev := a.budgetNow()
	m := make(map[string]any, len(ev)+2)
	for k, v := range ev {
		m[k] = v
	}
	m["configPath"] = a.userFileLabel("budget.json")
	w := []any{}
	for i, s := range a.budgetCfg.Warnings {
		if i >= 20 {
			break
		}
		w = append(w, s)
	}
	m["warnings"] = w
	return m
}
