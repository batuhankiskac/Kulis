package app

import (
	"cmp"
	"math"
	"math/big"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/budget"
	"kulis/internal/dayfeed"
	"kulis/internal/event"
	"kulis/internal/hidden"
	"kulis/internal/insights"
	"kulis/internal/notifier"
	"kulis/internal/pricewatch"
	"kulis/internal/pricing"
	"kulis/internal/project"
	"kulis/internal/repocommits"
	"kulis/internal/safe"
	"kulis/internal/search"
	"kulis/internal/server"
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
	insights    *insights.Insights
	search      *search.Search
	resolver    *project.Resolver
	runs        *workflowruns.Runs
	tools       *toolhealth.Health
	tests       *testhealth.Health
	waste       *waste.Tracker
	wait        *waiting.Tracker
	feed        *dayfeed.Feed
	commits     *repocommits.Commits
	archive     *sessionarchive.Archive
	priceWatch  *pricewatch.Watch
	budgetCfg   budget.LoadResult
	budgetAl    *budget.Alerts
	hiddenCfg   hidden.LoadResult
	hidden      *hidden.Filter
	hiddenOn    bool
	hiddenLinks []string // paths of hidden.json whose links are still to be followed
	realHome    string   // the home folder with its symbolic links resolved

	branchHints   map[string]string
	branchOrder   []string
	projectBySid  map[string]projCache
	hiddenSess    map[string]bool
	hold          *placeHold // only during the first scan, while hidden.json is in use
	hiddenCwdMemo map[string]bool
	flagMemo      map[string]string
	lastPriceAt   float64
}

type projCache struct {
	cwd  string
	proj *project.Project
}

func (a *App) initExtras(saved *historyState) {
	x := &extras{branchHints: map[string]string{}, projectBySid: map[string]projCache{}, hiddenSess: map[string]bool{},
		hiddenCwdMemo: map[string]bool{}, flagMemo: map[string]string{}, lastPriceAt: nowMs()}
	a.x = x
	clock := nowMs
	x.insights = insights.New(insights.Options{Now: clock, Alert: a.alertNote, Shorten: a.red.Path, Label: a.label})
	x.search = search.New(search.Options{Now: clock, Redact: func(t string) string { return a.red.StrN(t, searchTextMax) }})
	x.resolver = project.New(project.Options{Env: adapters.Env{Home: a.o.Home, Platform: platform(), Now: nowMs()}, Now: clock, NoFsAccess: a.o.Demo})
	x.runs = workflowruns.New(workflowruns.Options{Now: clock})
	x.tests = testhealth.New(testhealth.Options{Now: clock})
	x.waste = waste.New(waste.Options{Now: clock})
	x.wait = waiting.New(waiting.Options{Now: clock})
	// The feed must remember every session of the store: one it has forgotten counts as started now (R99-A3).
	feedSessions := 100_000.0
	x.feed = dayfeed.New(dayfeed.Options{Now: clock, MaxSessions: &feedSessions})
	x.commits = repocommits.New(repocommits.Options{Now: clock})
	x.archive = sessionarchive.New(sessionarchive.Options{Now: clock})
	if a.o.Demo {
		cfg, _ := budget.NormalizeConfig(map[string]any{"dailyUsd": 25.0, "weeklyUsd": 80.0, "monthlyUsd": 200.0})
		x.budgetCfg = budget.LoadResult{Config: cfg}
		x.hidden = hidden.NewFilter(map[string]any{"projects": []any{}, "paths": []any{}})
	} else {
		x.hiddenCfg = hidden.LoadConfig(hidden.LoadOptions{Home: a.o.Home})
		x.hidden = hidden.NewFilter(x.hiddenCfg.Config)
	}
	x.hiddenOn = x.hidden != nil && x.hidden.HiddenCount > 0
	x.hiddenLinks = slices.Clone(x.hiddenCfg.Config.Paths)
	a.followHiddenLinks()
	if !a.o.Demo {
		x.budgetCfg = budget.LoadConfig(budget.LoadOptions{Home: a.o.Home, Hidden: x.hidden.IsHiddenArchiveName})
	}
	x.tools = toolhealth.New(toolhealth.Options{Now: clock, TrackSessions: x.hiddenOn})
	if x.hiddenOn {
		x.realHome, _ = x.resolver.RealPath(a.o.Home)
	}
	var st historyState
	if saved != nil {
		st = *saved
	}
	if st.Sessions != nil {
		if x.hiddenOn {
			x.archive.LoadState(hidden.FilterSessionArchive(st.Sessions, x.hidden))
		} else {
			x.archive.LoadState(st.Sessions)
		}
	}
	var pw, ba any
	if st.Prices != nil {
		pw = st.Prices
	}
	if st.Budget != nil {
		ba = st.Budget
	}
	x.priceWatch = pricewatch.New(pricewatch.Options{State: pw})
	x.budgetAl = budget.NewAlerts(budget.AlertsOptions{Alert: a.alertNote, Now: clock, State: ba, Hidden: x.hidden.IsHiddenArchiveName})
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
	at := nowMs()
	func() {
		defer func() { _ = recover() }()
		a.x.feed.AddAlert(dayfeed.Alert{Kind: kind, Level: "warn", At: &at})
	}()
	frame := map[string]any{"id": n["key"], "level": "warn", "native": false}
	for k, v := range n {
		frame[k] = v
	}
	a.bus.Emit("notify", a.out(frame))
	return true
}

var _ = notifier.Note(nil)

// ---- project attribution --------------------------------------------------------------------------------------

func (a *App) resolveProject(cwd string) *project.Project {
	if a.demoRun != nil {
		if p := a.demoRun.ProjectOf(cwd); p != nil {
			return &project.Project{Key: p.Key, Name: p.Name}
		}
		return nil
	}
	return a.x.resolver.ResolveProject(cwd)
}

func (a *App) projectOfX(sid string, s *store.Session) *project.Project {
	if s == nil || s.Cwd == "" {
		return nil
	}
	if c, ok := a.x.projectBySid[sid]; ok && c.cwd == s.Cwd {
		return c.proj
	}
	p := a.resolveProject(s.Cwd)
	if p != nil && p.Unsure {
		return p // the resolver asks again in a few minutes
	}
	a.x.projectBySid[sid] = projCache{cwd: s.Cwd, proj: p}
	return p
}

func (a *App) branchOf(sid string, proj *project.Project) (string, bool) {
	hint, has := a.x.branchHints[sid]
	return a.branchFor(proj, hint, has)
}

// branchFor is the hint, else the branch the repository is on now.
func (a *App) branchFor(proj *project.Project, hint string, has bool) (string, bool) {
	if a.o.Demo || proj == nil || proj.Root == "" {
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
	return a.resolveProject(ev.Cwd)
}

func (a *App) branchOfUsage(ev *event.Event, proj *project.Project) (string, bool) {
	if ev.Branch != "" {
		return a.branchFor(proj, ev.Branch, true)
	}
	return a.branchOf(ev.SessionID, proj)
}

// ---- hidden projects (fail closed) ----------------------------------------------------------------------------

// followHiddenLinks also hides the folders behind the symbolic links that hidden.json names: an agent often records those
// (R100-B2). A path whose disk does not answer stays in hiddenLinks and is asked again (R101-D2).
func (a *App) followHiddenLinks() {
	a.x.hiddenLinks = slices.DeleteFunc(a.x.hiddenLinks, func(p string) bool {
		real, answered := a.x.resolver.RealPath(filepath.FromSlash(p))
		if real != "" {
			a.x.hidden.AlsoPath(real)
			clear(a.x.hiddenCwdMemo) // the answers so far did not know this folder
		}
		return answered
	})
}

func (a *App) cwdIsHidden(cwd string) bool {
	if !a.x.hiddenOn || cwd == "" {
		return false
	}
	if len(a.x.hiddenLinks) > 0 {
		a.followHiddenLinks()
	}
	if v, ok := a.x.hiddenCwdMemo[cwd]; ok {
		return v
	}
	sure := true
	hit := func() (hit bool) {
		defer func() {
			if recover() != nil {
				hit = false
			}
		}()
		if a.folderIsHidden(cwd, &sure) {
			return true
		}
		if a.o.Demo {
			return false
		}
		// The same folder under the name behind a symbolic link (R100-B2).
		real, answered := a.x.resolver.RealPath(cwd)
		sure = sure && answered
		if real != "" && real != filepath.Clean(cwd) && a.folderIsHidden(real, &sure) {
			return true
		}
		// Not reachable, or the repository could not be looked up: it is one of the folders above, so any of their names
		// decides (R98-A2, R100-A2).
		return (!sure || !a.x.resolver.Reachable(cwd)) && (a.underHiddenName(cwd) || real != "" && a.underHiddenName(real))
	}()
	if !sure {
		return hit // the disk did not answer: asked again with the next event
	}
	if len(a.x.hiddenCwdMemo) >= 2000 {
		for k := range a.x.hiddenCwdMemo {
			delete(a.x.hiddenCwdMemo, k)
			break
		}
	}
	a.x.hiddenCwdMemo[cwd] = hit
	return hit
}

// folderIsHidden matches a folder, its project and, for a git worktree or submodule, the repository it belongs to
// (R100-B1). It clears sure when the project could not be looked up.
func (a *App) folderIsHidden(cwd string, sure *bool) bool {
	h := a.x.hidden
	if h.IsHiddenCwd(cwd) {
		return true
	}
	p := a.resolveProject(cwd)
	if p == nil {
		return false
	}
	if h.IsHiddenProject(p.Name) {
		return true
	}
	if p.Unsure {
		*sure = false
		return false
	}
	if a.o.Demo {
		return false
	}
	main, twin := a.x.resolver.MainRepo(p.Root)
	if main == "" {
		return false
	}
	if rel, err := filepath.Rel(p.Root, filepath.Clean(safe.PlainPath(cwd))); err == nil && h.IsHiddenCwd(filepath.Join(twin, rel)) {
		return true // a folder in the checkout that is hidden by its path in the repository (R101-A3)
	}
	return h.IsHiddenCwd(main) || h.IsHiddenCwd(twin)
}

// underHiddenName reports whether a folder on the way to cwd has the name of a hidden project. It decides for a cwd that
// is gone or does not answer: the repository above it cannot be found then, so its name alone must be enough (R98-A2).
// The home folder and what is above it do not count.
func (a *App) underHiddenName(cwd string) bool {
	parts := func(p string) []string {
		return strings.FieldsFunc(filepath.Clean(p), func(r rune) bool { return r == '/' || r == '\\' })
	}
	segs := parts(cwd)
	for _, h := range []string{a.o.Home, a.x.realHome} {
		home := parts(h)
		if h != "" && len(home) > 0 && len(segs) >= len(home) && slices.Equal(segs[:len(home)], home) {
			segs = segs[len(home):]
			break
		}
	}
	return slices.ContainsFunc(segs, a.x.hidden.IsHiddenProject)
}

func (a *App) filterHidden(events []event.Event) ([]event.Event, []string) {
	if !a.x.hiddenOn {
		return events, nil
	}
	var newly, queue []string
	mark := func(sid string) {
		if sid == "" || a.x.hiddenSess[sid] {
			return
		}
		a.x.hiddenSess[sid] = true
		newly = append(newly, sid)
		queue = append(queue, sid)
	}
	for i := range events {
		ev := &events[i]
		if ev.SessionID == "" {
			continue
		}
		if a.cwdIsHidden(ev.Cwd) {
			mark(ev.SessionID)
		} else if ev.ParentSessionID != "" && a.x.hiddenSess[ev.ParentSessionID] {
			mark(ev.SessionID)
		} else if k := a.store.Get(ev.SessionID); k != nil && (a.cwdIsHidden(k.Cwd) || (k.ParentID != "" && a.x.hiddenSess[k.ParentID])) {
			mark(ev.SessionID)
		}
	}
	for qi := 0; qi < len(queue) && qi < 2000; qi++ {
		sid := queue[qi]
		if a.store.Get(sid) != nil {
			a.noteSessions(sortedKeys(a.store.SettleAdoption())) // its children must be known before it goes
		}
		if k := a.store.Get(sid); k != nil {
			for _, c := range k.Children {
				mark(c)
			}
		}
		for _, c := range a.store.ParkedChildren(sid) {
			mark(c)
		}
		for i := range events {
			if events[i].ParentSessionID == sid {
				mark(events[i].SessionID)
			}
		}
	}
	out := events[:0:0]
	for _, ev := range events {
		if ev.SessionID != "" && a.x.hiddenSess[ev.SessionID] {
			continue
		}
		out = append(out, ev)
	}
	return out, newly
}

func (a *App) purgeHidden(id string) {
	defer func() { _ = recover() }()
	s := a.store.Get(id)
	if s != nil {
		// Edit conflicts and replay frames still name the session's files (only a session the store knew has any).
		a.x.insights.Forget(id)
	}
	a.x.wait.Forget(id)
	a.x.tools.ForgetSession(id)
	a.x.tests.ForgetSession(id) // not its whole project: that can be a visible one it has left (R101-A1)
	a.forgetSession(id)
	// During the first scan too when it was listed: a client that connected meanwhile shows it already, and the full
	// list sent at the end only adds sessions.
	if a.ready || s != nil {
		a.bus.Emit("patch", server.Patch{Removed: []string{id}})
	}
}

// maxBranchHints is more than the sessions of any scan: the first scan reads the newest sessions first, so a cap within
// reach would drop the branches of the sessions in use (R100-A4).
const maxBranchHints = 100_000

// ---- per-event observers --------------------------------------------------------------------------------------

// observeEvent passes one event on. cwd is the folder its session was in at that point (see places.follow).
func (a *App) observeEvent(ev *event.Event, cwd string, touched map[string]bool) {
	defer func() { _ = recover() }()
	if ev.Branch != "" {
		if _, ok := a.x.branchHints[ev.SessionID]; !ok {
			if len(a.x.branchHints) >= maxBranchHints && len(a.x.branchOrder) > 0 {
				delete(a.x.branchHints, a.x.branchOrder[0])
				a.x.branchOrder = a.x.branchOrder[1:]
			}
			a.x.branchOrder = append(a.x.branchOrder, ev.SessionID)
		}
		a.x.branchHints[ev.SessionID] = ev.Branch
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
	if !(a.x.hiddenOn && (s == nil || s.Cwd == "")) {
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

func (a *App) insightFieldsX(id string, f map[string]any) {
	defer func() { _ = recover() }()
	if c := a.x.insights.BySession(id, math.NaN()); len(c) > 0 {
		f["conflicts"] = c
	}
	if st := a.x.insights.Stuck(id, math.NaN()); st != nil {
		f["stuck"] = map[string]any{"reason": st.Reason, "since": st.Since}
	}
}

func (a *App) refreshInsightFlags() {
	defer func() { _ = recover() }()
	for _, s := range a.store.List() {
		f := map[string]any{}
		a.insightFieldsX(s.ID, f)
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
	if s == nil || (a.x.hiddenOn && a.x.hiddenSess[s.ID]) {
		return
	}
	if _, ok := a.pendingLive[s.ID]; ok {
		return
	}
	c := a.costView(s.ID)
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
	defer func() { _ = recover() }()
	res := a.x.priceWatch.Observe(a.usedPriceRows(), at)
	for _, ch := range res.Changes {
		body := ch.Model + ": input " + fmtRate(ch.From.InputPerM) + " → " + fmtRate(ch.To.InputPerM) + ", output " +
			fmtRate(ch.From.OutputPerM) + " → " + fmtRate(ch.To.OutputPerM) + " per million tokens."
		a.alertNote("price:"+ch.Key+":"+jsNum(ch.To.InputPerM)+":"+jsNum(ch.To.OutputPerM), "Model price changed", body)
	}
}

func (a *App) budgetNow() map[string]any {
	sv := a.statsNow()
	var rows any = []any{}
	func() {
		defer func() { _ = recover() }()
		if r := a.stats.Projects("30d", nowMs()); r != nil {
			rows = r
		}
	}()
	return budget.Evaluate(budget.EvalOptions{Config: a.x.budgetCfg.Config, Windows: sv["windows"], Projects: rows, Now: nowMs()})
}

func sortedKeys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

var _ = filepath.Join
var _ = time.Second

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

func testhealthMeta(project, harness string) testhealth.Meta {
	return testhealth.Meta{Project: project, Harness: harness}
}
