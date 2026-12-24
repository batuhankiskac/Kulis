package app

import (
	"math"
	"net/url"

	"kulis/internal/history"
	"kulis/internal/jsx"
	"kulis/internal/sessionarchive"
	"kulis/internal/store"
)

// saveHistory writes the history file. Takes a.mu, but not while it writes: a.saving keeps the saves apart and in order.
func (a *App) saveHistory() {
	if a.history == nil {
		return
	}
	a.saving.Lock()
	defer a.saving.Unlock()
	defer a.guard("history")
	if sections := a.historySections(); sections != nil {
		a.history.Save(sections...)
	}
}

// historySections builds what is saved, nil before the app is ready. Every part exports a copy: nothing in it is shared
// with the live state. Takes a.mu.
func (a *App) historySections() []history.Section {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.ready {
		return nil
	}
	sections := []history.Section{ // in the order of the file; each is read where its part is built
		{Key: "stats", Value: a.stats.ExportArchive(jsx.NowMs())},
		{Key: "limits", Value: a.limits.ledger.ExportState()},
		{Key: "net", Value: a.netState()},
		{Key: "alerts", Value: a.limits.alerts.ExportState()},
		{Key: "budget", Value: a.budgetAl.ExportState()},
		{Key: "prices", Value: a.priceWatch.ExportState()},
		{Key: "limitSamples", Value: a.limits.history.ExportState()},
		{Key: "sessions", Value: a.archive.ExportState()},
	}
	for i, s := range sections {
		sections[i].Value = a.hide.Scrub(s.Key, s.Value)
	}
	return sections
}

func (a *App) noteArchive(s *store.Session) {
	if s == nil || a.hide.Has(s.ID) {
		return
	}
	if _, ok := a.pendingLive[s.ID]; ok {
		return
	}
	c := a.costs.View(s.ID)
	basis, _ := c["basis"].(string)
	var api, billed *float64
	if basis != "none" && basis != "unpriced" {
		v := c["apiEquivalentUsd"].(float64)
		api = &v
	}
	if b, ok := c["billedUsd"].(float64); ok {
		billed = &b
	}
	in := sessionarchive.Input{ID: s.ID, Harness: s.Harness, Model: s.Model, Project: s.Project, Basis: basis,
		StartedAt: s.StartedAt, LastActivityAt: s.LastActivityAt,
		Tokens:           float64(s.Tokens.In + s.Tokens.Out + s.Tokens.CacheRead + s.Tokens.CacheWrite),
		ApiEquivalentUsd: api, BilledUsd: billed, Partial: c["partial"] == true}
	if p := a.projectOf(s.ID, s); p != nil {
		in.ProjectKey = p.Key
	}
	a.archive.Upsert(in)
}

func (a *App) archiveView(q url.Values) any {
	n := 30.0
	if f, ok := parseNum(q.Get("days")); ok {
		n = math.Min(400, math.Max(1, math.Floor(f)))
	}
	return map[string]any{"days": n, "sessions": a.archive.List(sessionarchive.ListOptions{Days: n, At: jsx.NowMs(), Limit: 200})}
}
