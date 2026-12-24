package app

import (
	"cmp"
	"math"
	"math/big"
	"regexp"
	"strings"

	"kulis/internal/budget"
	"kulis/internal/dayfeed"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/hidden"
	"kulis/internal/hiding"
	"kulis/internal/history"
	"kulis/internal/insights"
	"kulis/internal/jsx"
	"kulis/internal/ordmap"
	"kulis/internal/pricewatch"
	"kulis/internal/pricing"
	"kulis/internal/project"
	"kulis/internal/repocommits"
	"kulis/internal/search"
	"kulis/internal/sessionarchive"
	"kulis/internal/store"
	"kulis/internal/testhealth"
	"kulis/internal/toolhealth"
	"kulis/internal/waiting"
	"kulis/internal/waste"
	"kulis/internal/workflowruns"
)

const searchTextMax = 400 // = search.js CLIP

// extras are the stage-2 parts of app.js: insights, search, project attribution, diagnostics, archive, budget.
type extras struct {
	insights   *insights.Insights
	search     *search.Search
	resolver   *project.Resolver
	runs       *workflowruns.Runs
	tools      *toolhealth.Health
	tests      *testhealth.Health
	waste      *waste.Tracker
	wait       *waiting.Tracker
	feed       *dayfeed.Feed
	commits    *repocommits.Commits
	archive    *sessionarchive.Archive
	priceWatch *pricewatch.Watch
	budgetCfg  budget.LoadResult
	budgetAl   *budget.Alerts

	branchHints  ordmap.Map[string, string]
	projectBySid map[string]projCache
	flagMemo     map[string]string
}

type projCache struct {
	cwd  string
	proj *project.Project
}

func (a *App) initExtras(saved history.State) {
	x := &extras{projectBySid: map[string]projCache{},
		flagMemo: map[string]string{}}
	a.x = x
	clock := jsx.NowMs
	x.insights = insights.New(insights.Options{Now: clock, Alert: a.alertNote, Shorten: a.red.Path, Label: a.label})
	x.search = search.New(search.Options{Now: clock, Redact: func(t string) string { return a.red.StrN(t, searchTextMax) }})
	x.resolver = project.New(project.Options{Env: harness.Env{Home: a.o.Home, Platform: jsx.Platform(), Now: jsx.NowMs()}, Now: clock, NoFsAccess: a.o.Demo})
	x.runs = workflowruns.New(workflowruns.Options{Now: clock})
	x.tests = testhealth.New(testhealth.Options{Now: clock})
	x.waste = waste.New(waste.Options{Now: clock})
	x.wait = waiting.New(waiting.Options{Now: clock})
	x.feed = dayfeed.New(dayfeed.Options{Now: clock})
	x.commits = repocommits.New(repocommits.Options{Now: clock})
	x.archive = sessionarchive.New(sessionarchive.Options{Now: clock})
	a.hide = a.newGate(a.src.hidden())
	for k, v := range saved.Sections {
		saved.Sections[k] = a.hide.Scrub(k, v)
	}
	x.budgetCfg = a.src.budget()
	x.tools = toolhealth.New(toolhealth.Options{Now: clock, TrackSessions: a.hide.Active()})
	if st := saved.Sections["sessions"]; st != nil {
		x.archive.LoadState(st)
	}
	x.priceWatch = pricewatch.New(pricewatch.Options{State: saved.Sections["prices"]})
	x.budgetAl = budget.NewAlerts(budget.AlertsOptions{Alert: a.alertNote, Now: clock, State: saved.Sections["budget"], Hidden: a.hide.IsHiddenArchiveName})
}

func (a *App) newGate(cfg hidden.LoadResult) *hiding.Gate {
	return hiding.New(hiding.Options{Config: cfg, Home: a.o.Home, Resolver: a.x.resolver, Store: a.store, Settled: a.noteSessions})
}

// alertNote: conflict / stuck / limit / budget / price notices through the notifier (never before MarkReady).
var nonKind = regexp.MustCompile(`[^a-zA-Z0-9_-]`)

func (a *App) alertNote(key, title, body string) bool {
	n := a.notifier.Alert(key, a.red.Str(title), a.red.Str(body))
	if n == nil {
		return false
	}
	kind := strings.SplitN(key, ":", 2)[0]
	kind = nonKind.ReplaceAllString(kind, "")
	if len(kind) > 24 {
		kind = kind[:24]
	}
	if kind == "" {
		kind = "alert"
	}
	at := jsx.NowMs()
	a.x.feed.AddAlert(dayfeed.Alert{Kind: kind, Level: "warn", At: &at})
	frame := map[string]any{"id": n["key"], "level": "warn", "native": false}
	for k, v := range n {
		frame[k] = v
	}
	a.emit("notify", frame)
	return true
}

// ---- project attribution --------------------------------------------------------------------------------------

func (a *App) projectOfX(sid string, s *store.Session) *project.Project {
	if s == nil || s.Cwd == "" {
		return nil
	}
	if c, ok := a.x.projectBySid[sid]; ok && c.cwd == s.Cwd {
		return c.proj
	}
	p := a.src.project(s.Cwd)
	if p != nil && p.Unsure {
		return p // the resolver asks again in a few minutes
	}
	a.x.projectBySid[sid] = projCache{cwd: s.Cwd, proj: p}
	return p
}

func (a *App) branchOf(sid string, proj *project.Project) (string, bool) {
	hint, has := a.x.branchHints.Get(sid)
	return a.branchFor(proj, hint, has)
}

// branchFor is the hint, else the branch the repository is on now.
func (a *App) branchFor(proj *project.Project, hint string, has bool) (string, bool) {
	if proj == nil || proj.Root == "" {
		return hint, has
	}
	if b, ok := a.x.resolver.ResolveBranch(proj.Root, hint); ok {
		return b, true
	}
	return hint, has
}

// projectOfUsage is the project of the folder the session was in when it made the call (see places.follow).
func (a *App) projectOfUsage(ev *event.Event, s *store.Session) *project.Project {
	if ev.Cwd == "" || s == nil || ev.Cwd == s.Cwd {
		return a.projectOfX(ev.SessionID, s)
	}
	return a.src.project(ev.Cwd)
}

func (a *App) branchOfUsage(ev *event.Event, proj *project.Project) (string, bool) {
	if ev.Branch != "" {
		return a.branchFor(proj, ev.Branch, true)
	}
	return a.branchOf(ev.SessionID, proj)
}

// maxBranchHints is more than the sessions of any scan: the first scan reads the newest sessions first, so a cap within
// reach would drop the branches of the sessions in use (R100-A4).
const maxBranchHints = 100_000

// ---- per-event observers --------------------------------------------------------------------------------------

// observeEvent passes one event on. cwd is the folder its session was in at that point (see places.follow).
func (a *App) observeEvent(ev *event.Event, cwd string, touched map[string]bool) {
	defer a.guard("events")
	if ev.Branch != "" {
		a.x.branchHints.Set(ev.SessionID, ev.Branch)
		a.x.branchHints.Trim(maxBranchHints)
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
	a.x.insights.Observe(ev, meta)
	a.x.search.Index(ev, search.Meta{Harness: ev.Harness, Project: project})
	a.x.runs.Observe(ev)
	if !(a.hide.Active() && (s == nil || s.Cwd == "")) {
		a.x.tools.Observe(ev)
	}
	a.x.tests.Observe(ev, testhealth.Meta{Project: project, Harness: harness})
	switch ev.Type {
	case "tool", "tool_error", "exit", "end":
		touched[ev.SessionID] = true
		if ev.Tool != nil && len(ev.Tool.Files) > 0 {
			for _, p := range a.x.insights.Peers(ev.SessionID, math.NaN()) {
				touched[p] = true
			}
		}
	}
}

func (a *App) insightFields(id string, f map[string]any) {
	defer a.guard("insights")
	if c := a.x.insights.BySession(id, math.NaN()); len(c) > 0 {
		f["conflicts"] = c
	}
	if st := a.x.insights.Stuck(id, math.NaN()); st != nil {
		f["stuck"] = map[string]any{"reason": st.Reason, "since": st.Since}
	}
}

func (a *App) refreshInsightFlags() {
	defer a.guard("insights")
	for _, s := range a.store.List() {
		f := map[string]any{}
		a.insightFields(s.ID, f)
		sig := ""
		if len(f) > 0 {
			sig = jsonStr(f)
		}
		if a.x.flagMemo[s.ID] == sig {
			continue
		}
		if sig != "" {
			a.x.flagMemo[s.ID] = sig
		} else {
			delete(a.x.flagMemo, s.ID)
		}
		a.dirty[s.ID] = struct{}{}
	}
	a.flushDirty()
}

// noteArchive keeps a compact summary of a session in the persistent archive.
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
	if p := a.projectOfX(s.ID, s); p != nil {
		in.ProjectKey = p.Key
	}
	a.x.archive.Upsert(in)
}

// ---- prices ---------------------------------------------------------------------------------------------------

func fmtRate(v float64) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return "—"
	}
	return "$" + jsFixed(v, 2)
}

func (a *App) usedPriceRows() []pricewatch.Row {
	seen := map[string]bool{}
	var rows []pricewatch.Row
	for _, s := range a.store.List() {
		if s.Model == "" {
			continue
		}
		key := s.Provider + "\x00" + s.Model
		if seen[key] {
			continue
		}
		seen[key] = true
		e := pricing.MatchModel(a.table, s.Model, s.Provider)
		if e == nil {
			continue
		}
		rows = append(rows, pricewatch.Row{Model: s.Model, Provider: s.Provider, InputPerM: e.InputPerM, OutputPerM: e.OutputPerM, CacheReadPerM: e.CacheReadPerM})
	}
	return rows
}

func (a *App) checkPrices(at float64) {
	defer a.guard("price watch")
	for _, ch := range a.x.priceWatch.Observe(a.usedPriceRows(), at) {
		body := ch.Model + ": input " + fmtRate(ch.From.InputPerM) + " → " + fmtRate(ch.To.InputPerM) + ", output " +
			fmtRate(ch.From.OutputPerM) + " → " + fmtRate(ch.To.OutputPerM) + " per million tokens."
		a.alertNote("price:"+ch.Key+":"+jsx.NumString(ch.To.InputPerM)+":"+jsx.NumString(ch.To.OutputPerM), "Model price changed", body)
	}
}

func (a *App) budgetNow() map[string]any {
	sv := a.statsNow()
	var rows any = []any{}
	a.try("projects", func() {
		if r := a.stats.Projects("30d", jsx.NowMs()); r != nil {
			rows = r
		}
	})
	return budget.Evaluate(budget.EvalOptions{Config: a.x.budgetCfg.Config, Windows: sv["windows"], Projects: rows, Now: jsx.NowMs()})
}

// jsFixed is Number.prototype.toFixed: the exact binary value rounded half away from zero (Go's formatting rounds an
// exact tie to even).
func jsFixed(v float64, digits int) string {
	f := new(big.Float).SetPrec(2048).SetFloat64(v)
	scale := new(big.Float).SetPrec(2048).SetFloat64(math.Pow(10, float64(digits)))
	f.Mul(f, scale)
	half := new(big.Float).SetPrec(2048).SetFloat64(0.5)
	if f.Sign() >= 0 {
		f.Add(f, half)
	} else {
		f.Sub(f, half)
	}
	i, _ := f.Int(nil) // truncates toward zero
	s := i.String()
	neg := strings.HasPrefix(s, "-")
	s = strings.TrimPrefix(s, "-")
	for len(s) <= digits {
		s = "0" + s
	}
	if digits > 0 {
		s = s[:len(s)-digits] + "." + s[len(s)-digits:]
	}
	if neg && strings.Trim(s, "0.") != "" {
		s = "-" + s
	}
	return s
}
