// Package app is the composition root (port of src/app.js): adapters -> registry -> store/stats/pricing -> server.
//
// Invariants carried over from app.js (see its header for the long form):
//   - Read-only toward agent data: every transcript read goes through the tailer (guarded by safe.AssertReadable);
//     sqlite is opened read-only. Kulis' only write is internal/history (never in demo mode).
//   - Every outbound payload passes through the redactor (a.out). Raw store objects never reach the server.
//   - Usage events feed store tokens, stats buckets and cost bookkeeping with the same key, replace-by-key.
//   - No notification fires before the first full scan finished (notifier.MarkReady), and only finishes of
//     sessions this process saw active (from != "idle").
//   - Demo mode loads no adapters, touches no home file, starts no watcher and keeps no history.
//
// Concurrency: one mutex (a.mu) guards all app state. The scan goroutine, the demo ticker, the timers and the HTTP
// handlers each take it around their work. Bus emits never block (SSE clients have bounded queues).
package app

import (
	"database/sql"
	"math"
	"net/url"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/ctxwin"
	"kulis/internal/demo"
	"kulis/internal/event"
	"kulis/internal/history"
	"kulis/internal/jsx"
	"kulis/internal/notifier"
	"kulis/internal/perf"
	"kulis/internal/pricing"
	"kulis/internal/redact"
	"kulis/internal/registry"
	"kulis/internal/safe"
	"kulis/internal/server"
	"kulis/internal/sessusage"
	"kulis/internal/stats"
	"kulis/internal/store"
	"kulis/internal/tailer"
	"kulis/internal/watcher"
)

// Version is the reported server version (app.js VERSION).
const Version = "0.1.0"

const pseudoSession = store.PseudoSession

// Options of Start (the subset of startApp options the CLI uses, plus test seams).
type Options struct {
	Home        string
	Demo        bool
	Notify      bool
	ShowPaths   bool
	IdleMs      *float64
	FinishMs    *float64
	VaultPath   *string
	Port        int
	History     bool
	Seed        *int
	OnListening func(port int)
	// Adapters replaces the adapter list (tests). Nil = the built-in list.
	Adapters []adapters.Adapter
	// RepoRoot is where web/ and pricing/ live. "" = found next to the executable or the working directory.
	RepoRoot string
	// OpenSQLite opens a database read-only (nil: no sqlite sources are read).
	OpenSQLite func(path string) (*sql.DB, error)
}

// App is a running instance.
type App struct {
	o       Options
	mu      sync.Mutex
	closed  bool
	ready   bool
	started float64
	repo    string

	red      *redact.Redactor
	store    *store.Store
	stats    *stats.Stats
	bus      *server.Bus
	pricer   *pricing.Pricer
	table    *pricing.Table
	ctx      *ctxwin.Table
	notifier *notifier.Notifier
	history  *history.History
	usage    *sessusage.Usage
	registry *registry.Registry
	watcher  *watcher.Watcher
	demoRun  *demo.Demo
	demoHint *hintMap
	srv      *server.Server

	costByKey      map[string]costRec
	costBySession  map[string]*sessCost
	cacheByKey     map[string]cacheRec
	cacheBySession map[string]*cacheSess
	orphanUsage    map[string]event.Event
	orphanOrder    []string
	seenUnpriced   map[string]bool
	dirty          map[string]struct{}
	pendingLive    map[string]int

	statsMemoAt float64
	statsMemo   map[string]any

	scanMu       sync.Mutex
	scanRunning  bool
	scanPending  bool
	scanWaiters  []chan struct{}
	scanDone     chan struct{}
	stopTimers   chan struct{}
	timersDone   sync.WaitGroup
	lastStats    string
	lastHealth   string
	lastLimits   string
}

func nowMs() float64 { return float64(time.Now().UnixMilli()) }

// hintMap is the demo's live-hint sink (demo.Hints), read by tick.
type hintMap struct {
	mu sync.Mutex
	m  map[string]store.Hint
}

func (h *hintMap) Set(id string, alive bool, status string) {
	h.mu.Lock()
	a := alive
	h.m[id] = store.Hint{PidAlive: &a, RegistryStatus: status}
	h.mu.Unlock()
}
func (h *hintMap) Delete(id string) { h.mu.Lock(); delete(h.m, id); h.mu.Unlock() }
func (h *hintMap) copy() map[string]store.Hint {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make(map[string]store.Hint, len(h.m))
	for k, v := range h.m {
		out[k] = v
	}
	return out
}

// findRepo locates the directory holding web/ and pricing/ (the release layout puts the binary next to them, a
// source checkout runs it from go/ or the repository root).
func findRepo(explicit string) string {
	if explicit != "" {
		return explicit
	}
	var cands []string
	if exe, err := os.Executable(); err == nil {
		if r, err := filepath.EvalSymlinks(exe); err == nil {
			exe = r
		}
		d := filepath.Dir(exe)
		cands = append(cands, d, filepath.Dir(d), filepath.Dir(filepath.Dir(d)))
	}
	if wd, err := os.Getwd(); err == nil {
		cands = append(cands, wd, filepath.Dir(wd))
	}
	for _, c := range cands {
		if st, err := os.Stat(filepath.Join(c, "web", "index.html")); err == nil && !st.IsDir() {
			if _, err := os.Stat(filepath.Join(c, "pricing", "pricing.json")); err == nil {
				return c
			}
		}
	}
	if len(cands) > 0 {
		return cands[0]
	}
	return "."
}

func platform() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}

// Start builds the app, starts the server, runs the initial scan and arms the timers. It returns after the
// initial scan (the server listens before it, so the UI can show indexing progress).
func Start(o Options) (*App, error) {
	// Memory: the initial scan streams files in bounded batches; a tighter GC target keeps the peak close to the
	// live heap (the per-session summaries), which is small. GOGC / GOMEMLIMIT in the environment still win.
	if os.Getenv("GOGC") == "" {
		debug.SetGCPercent(50)
	}
	if o.Home == "" {
		o.Home, _ = os.UserHomeDir()
	}
	a := &App{o: o, started: nowMs(), repo: findRepo(o.RepoRoot),
		costByKey: map[string]costRec{}, costBySession: map[string]*sessCost{}, cacheByKey: map[string]cacheRec{},
		cacheBySession: map[string]*cacheSess{}, orphanUsage: map[string]event.Event{}, seenUnpriced: map[string]bool{},
		dirty: map[string]struct{}{}, pendingLive: map[string]int{}, statsMemoAt: math.Inf(-1),
		stopTimers: make(chan struct{}), demoHint: &hintMap{m: map[string]store.Hint{}}}
	username := ""
	if u, err := user.Current(); err == nil {
		username = u.Username
		if i := strings.LastIndexAny(username, `\`); i >= 0 {
			username = username[i+1:]
		}
	}
	a.red = redact.New(o.Home, username, o.ShowPaths)
	cfg := store.Config{}
	if o.IdleMs != nil {
		cfg.IdleMs = *o.IdleMs
	}
	if o.FinishMs != nil {
		cfg.FinishMs = *o.FinishMs
	}
	a.store = store.New(store.Options{Cfg: cfg, Redact: a.red.Str})
	a.stats = stats.New(stats.Options{})
	a.bus = server.NewBus()
	override := ""
	ctxOverride := ""
	if !o.Demo {
		override = filepath.Join(o.Home, ".config", "kulis", "pricing.json")
		ctxOverride = filepath.Join(o.Home, ".config", "kulis", "context.json")
	}
	a.table = pricing.Load(filepath.Join(a.repo, "pricing", "pricing.json"), override)
	a.ctx = ctxwin.Load(filepath.Join(a.repo, "pricing", "context.json"), ctxOverride)
	var demoPrices map[string]demo.FallbackPrice
	a.pricer = pricing.NewPricer(a.table, func(model, provider string) *pricing.FallbackPrice {
		if p, ok := demoPrices[model]; ok {
			return &pricing.FallbackPrice{In: p.In, Out: p.Out, CacheRead: p.CacheRead, CacheWrite: p.CacheWrite}
		}
		return nil
	})
	a.notifier = notifier.New(notifier.Options{Notify: o.Notify && !o.Demo})
	a.usage = sessusage.New(240)
	if !o.Demo && o.History {
		a.history = history.New(o.Home, nowMs)
		saved := a.history.Load()
		if saved.StatsRaw != nil {
			a.stats.LoadArchive(saved.StatsRaw)
		} else if saved.Stats != nil {
			a.stats.LoadArchive(saved.Stats)
		}
	}
	a.store.OnChange(func(ids map[string]struct{}) {
		for id := range ids {
			a.dirty[id] = struct{}{}
		}
	})

	if o.Demo {
		seed := 42
		if o.Seed != nil {
			seed = *o.Seed
		}
		a.demoRun = demo.New(demo.Options{Seed: seed, Emit: a.ingestLocked, LiveHints: a.demoHint})
		demoPrices = a.demoRun.OpenrouterPrices()
		a.mu.Lock()
		a.ingest(a.demoRun.History())
		a.mu.Unlock()
	} else {
		a.setupRegistry()
	}

	api := a.api()
	srv, err := server.Start(server.Options{Port: o.Port, WebRoot: filepath.Join(a.repo, "web"), API: api, Bus: a.bus})
	if err != nil {
		return nil, err
	}
	a.srv = srv
	if o.OnListening != nil {
		o.OnListening(srv.Port)
	}

	if a.registry != nil {
		stop := make(chan struct{})
		go func() {
			t := time.NewTicker(500 * time.Millisecond)
			defer t.Stop()
			for {
				select {
				case <-stop:
					return
				case <-t.C:
					a.bus.Emit("health", a.lockedHealth())
				}
			}
		}()
		a.runScan(true)
		close(stop)
		debug.FreeOSMemory() // hand the scan's transient buffers back to the OS
		a.watcher.Start()
	}

	a.mu.Lock()
	a.tickOnce(true, 0)
	a.tickOnce(true, store.DefaultCfg.GraceMs+1)
	a.ready = true
	a.notifier.MarkReady()
	a.saveHistory()
	a.mu.Unlock()
	if a.demoRun != nil {
		a.demoRun.Start()
		a.mu.Lock()
		a.tickOnce(false, 0)
		a.mu.Unlock()
	}
	a.mu.Lock()
	all := make([]map[string]any, 0)
	for _, s := range a.store.List() {
		all = append(all, a.sessionView(s))
	}
	a.mu.Unlock()
	a.bus.Emit("patch", server.Patch{Sessions: all})
	a.bus.Emit("health", a.lockedHealth())
	a.startTimers()
	return a, nil
}

func (a *App) setupRegistry() {
	vars := map[string]string{}
	for _, k := range []string{"XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "APPDATA", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "QWEN_HOME", "QWEN_RUNTIME_DIR", "GEMINI_CLI_HOME", "COPILOT_HOME", "FACTORY_DIR", "GOOSE_PATH_ROOT", "CLINE_DIR", "CLINE_DATA_DIR"} {
		if v := os.Getenv(k); v != "" {
			vars[k] = v
		}
	}
	env := adapters.Env{Home: a.o.Home, Platform: platform(), Vars: vars, Now: nowMs()}
	list := a.o.Adapters
	if list == nil {
		list = builtinAdapters()
	}
	guard := func(p string) error {
		var last error
		for _, ad := range list {
			if err := safe.AssertReadable(ad.ID(), p, env); err == nil {
				return nil
			} else {
				last = err
			}
		}
		if last == nil {
			last = safe.ErrDenied
		}
		return safe.ErrDenied
	}
	tl := tailer.New(tailer.Options{Guard: guard})
	open := a.o.OpenSQLite
	if open == nil {
		open = defaultOpenSQLite
	}
	a.registry = registry.New(list, registry.Options{
		Env: env, Tailer: tl, Guard: guard,
		OpenSQLite: func(p string) (*sql.DB, error) {
			if err := guard(p); err != nil {
				return nil, err
			}
			return open(p)
		},
		IsBusy: safe.IsBusyError, IsDenied: safe.IsDenied,
	})
	a.watcher = watcher.New(watcher.Options{OnHint: func() { go a.runScan(false) }})
}

// runScan runs one registry scan at a time; requests that arrive meanwhile merge into one follow-up scan.
// wait=true blocks until a scan that started after the call has finished.
func (a *App) runScan(wait bool) {
	a.scanMu.Lock()
	var ch chan struct{}
	if wait {
		ch = make(chan struct{})
		a.scanWaiters = append(a.scanWaiters, ch)
	}
	a.scanPending = true
	if a.scanRunning {
		a.scanMu.Unlock()
		if ch != nil {
			<-ch
		}
		return
	}
	a.scanRunning = true
	a.scanMu.Unlock()
	go a.pump()
	if ch != nil {
		<-ch
	}
}

func (a *App) pump() {
	for {
		a.scanMu.Lock()
		if !a.scanPending {
			a.scanRunning = false
			a.scanMu.Unlock()
			return
		}
		a.scanPending = false
		ws := a.scanWaiters
		a.scanWaiters = nil
		a.scanMu.Unlock()
		a.mu.Lock()
		closed := a.closed
		a.mu.Unlock()
		if !closed {
			a.registry.Scan(nil, a.ingestLocked)
		}
		for _, w := range ws {
			close(w)
		}
	}
}

func (a *App) ingestLocked(evs []event.Event) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return
	}
	a.ingest(evs)
}

func (a *App) out(v any) any { return a.red.Deep(v) }

// insightFields adds conflicts/stuck flags (core/insights.js); nothing until insights are ported.
func (a *App) insightFields(id string, f map[string]any) {}

func headUnits(s string, n int) string { return jsx.Head(s, n) }

// ---- ingest ------------------------------------------------------------------------------------------------

func (a *App) ingest(events []event.Event) {
	if len(events) == 0 {
		return
	}
	kept := events[:0:0]
	for _, ev := range events {
		if ev.SessionID != pseudoSession {
			kept = append(kept, ev)
		}
	}
	if len(kept) == 0 {
		return
	}
	changed := a.store.Apply(kept)
	for id := range changed {
		a.dirty[id] = struct{}{}
	}
	for i := range kept {
		ev := &kept[i]
		if ev.Type != "usage" || ev.Tokens == nil {
			continue
		}
		a.applyUsageEvent(*ev)
	}
	if len(a.orphanUsage) > 0 {
		a.retryOrphans()
	}
	// JS iterates the changed Set in insertion order (roughly event order); stats tie-breaks depend on the order
	// sessions were first upserted, so follow the batch's event order, then any remaining ids sorted.
	order := make([]string, 0, len(changed))
	seen := make(map[string]bool, len(changed))
	addID := func(id string) {
		if _, ok := changed[id]; ok && !seen[id] {
			seen[id] = true
			order = append(order, id)
		}
	}
	for i := range kept {
		addID(kept[i].ParentSessionID)
		addID(kept[i].SessionID)
	}
	var rest []string
	for id := range changed {
		if !seen[id] {
			rest = append(rest, id)
		}
	}
	sort.Strings(rest)
	order = append(order, rest...)
	for _, id := range order {
		s := a.store.Get(id)
		if s == nil {
			continue
		}
		proj := s.Project
		a.stats.UpsertSession(stats.SessionInfo{ID: s.ID, Harness: s.Harness, ParentID: s.ParentID, StartedAt: s.StartedAt, LastActivityAt: s.LastActivityAt, Project: &proj})
	}
	a.flushDirty()
}

const orphanMax = 2000

func (a *App) retryOrphans() {
	keys := append([]string(nil), a.orphanOrder...)
	for _, k := range keys {
		ev, ok := a.orphanUsage[k]
		if !ok {
			continue
		}
		s := a.store.Get(ev.SessionID)
		if s != nil && (s.Model != "" || a.parentModel(s, ev.Harness) != "") {
			a.applyUsageEvent(ev)
		}
	}
	// compact the order list
	n := a.orphanOrder[:0]
	for _, k := range a.orphanOrder {
		if _, ok := a.orphanUsage[k]; ok {
			n = append(n, k)
		}
	}
	a.orphanOrder = n
}

func (a *App) applyUsageEvent(ev event.Event) {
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
	model := ev.Model
	if model == "" && s != nil {
		model = s.Model
	}
	if model == "" {
		model = a.parentModel(s, ev.Harness)
	}
	provider := ev.Provider
	if provider == "" && s != nil {
		provider = s.Provider
	}
	pr := a.pricer.Price(pricing.Usage{Key: ev.Key, Model: model, Provider: provider, Tokens: ev.Tokens, ReportedCost: ev.ReportedCost})
	p := priceResult{Api: pr.ApiEquivalentUsd, Billed: pr.BilledUsd, Basis: pr.Basis, Source: pr.Source}
	if model == "" && s != nil && s.ParentID != "" && len(a.orphanUsage) < orphanMax {
		if _, ok := a.orphanUsage[ev.Key]; !ok {
			a.orphanOrder = append(a.orphanOrder, ev.Key)
		}
		a.orphanUsage[ev.Key] = ev
	} else {
		delete(a.orphanUsage, ev.Key)
	}
	if model != "" && (p.Basis == "unpriced" || p.Source == "openrouter") && len(a.seenUnpriced) < 200 {
		a.seenUnpriced[model+"\x00"+provider] = true
	}
	a.applyCost(ev.Key, ev.SessionID, p)
	var saved *float64
	if ev.Tokens != nil {
		saved = perf.CacheSavingsUsd(float64(ev.Tokens.CacheRead), a.pricer.Rates(model, provider))
	}
	a.applyCache(ev.Key, ev.SessionID, saved)
	a.usage.Record(sessusage.Rec{Key: ev.Key, Sid: ev.SessionID, Ts: ev.Ts, Model: model, Provider: provider, Tokens: ev.Tokens,
		ApiEquivalentUsd: p.Api, BilledUsd: p.Billed, Basis: p.Basis, DurationMs: ev.DurationMs, TtftMs: ev.TtftMs})
	project := ""
	if s != nil {
		project = s.Project
	}
	proj := a.projectOf(ev.SessionID, s)
	u := stats.Usage{Key: ev.Key, Ts: ev.Ts, Harness: ev.Harness, Provider: provider, Model: model, Project: project,
		SessionID: ev.SessionID, Tokens: *ev.Tokens, ApiEquivalentUsd: p.Api, BilledUsd: p.Billed, DurationMs: ev.DurationMs,
		TtftMs: ev.TtftMs, SpeedBasis: ev.SpeedBasis, StopReason: ev.StopReason, ErrorStatus: ev.ErrorStatus,
		ErrorText: ev.ErrorText, CacheSavedUsd: saved}
	if proj != nil {
		u.Project = proj.name
		u.ProjectKey, u.ProjectName, u.Branch = proj.key, proj.name, proj.branch
	}
	a.stats.AddUsage(u)
	a.dirty[ev.SessionID] = struct{}{}
}

type priceResult struct {
	Api, Billed   *float64
	Basis, Source string
}

// projectRef is a resolved project (core/project.js); nil until project resolution is ported.
type projectRef struct{ key, name, branch string }

func (a *App) projectOf(sid string, s *store.Session) *projectRef {
	if a.demoRun != nil && s != nil && s.Cwd != "" {
		if p := a.demoRun.ProjectOf(s.Cwd); p != nil {
			return &projectRef{key: p.Key, name: p.Name}
		}
	}
	return nil
}

func (a *App) flushDirty() {
	if len(a.dirty) == 0 {
		return
	}
	var sessions []map[string]any
	ids := make([]string, 0, len(a.dirty))
	for id := range a.dirty {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		if s := a.store.Get(id); s != nil {
			sessions = append(sessions, a.sessionView(s))
		}
	}
	a.dirty = map[string]struct{}{}
	if len(sessions) > 0 && a.ready {
		a.bus.Emit("patch", server.Patch{Sessions: sessions})
	}
}

// ---- liveness tick -------------------------------------------------------------------------------------------

const pendingTitle = "Started, no transcript yet (waiting for the first model answer)"

func (a *App) syncPendingStarts(hints map[string]store.Hint) {
	list := a.registry.PendingStarts()
	seen := map[string]bool{}
	var events []event.Event
	for _, p := range list {
		if p.Pid <= 0 || !store.PidAlive(p.Pid) {
			continue
		}
		id := p.Harness + ":start:" + strconv.Itoa(p.Pid) + ":" + jsNum(p.StartedAt)
		seen[id] = true
		t := true
		hints[id] = store.Hint{PidAlive: &t, RegistryStatus: "busy"}
		if _, ok := a.pendingLive[id]; !ok {
			a.pendingLive[id] = p.Pid
			events = append(events, event.Event{Key: id + ":session", Harness: p.Harness, SessionID: id, Ts: p.StartedAt, Type: "session", Title: pendingTitle, Cwd: p.Cwd})
		}
	}
	for id := range a.pendingLive {
		if seen[id] {
			continue
		}
		delete(a.pendingLive, id)
		known := a.store.Get(id) != nil
		a.forgetSession(id)
		if known && a.ready {
			a.bus.Emit("patch", server.Patch{Removed: []string{id}})
		}
	}
	if len(events) > 0 {
		a.ingest(events)
	}
}

func jsNum(f float64) string { return strconv.FormatFloat(f, 'f', -1, 64) }

func (a *App) forgetSession(id string) {
	a.store.Forget(id)
	a.stats.ForgetSession(id)
	a.usage.Forget(id)
	delete(a.costBySession, id)
	delete(a.cacheBySession, id)
	delete(a.dirty, id)
	a.statsMemo = nil
}

func (a *App) tickOnce(silent bool, offsetMs float64) {
	var hints map[string]store.Hint
	if a.registry != nil {
		raw := a.registry.LiveHints()
		entries := make([]store.HintEntry, len(raw))
		for i, h := range raw {
			entries[i] = store.HintEntry{SessionID: h.SessionID, Pid: h.Pid, RegistryStatus: h.RegistryStatus, UpdatedAt: h.UpdatedAt}
		}
		hints = store.MergeHints(entries, nil)
		a.syncPendingStarts(hints)
	} else {
		hints = a.demoHint.copy()
	}
	trs := a.store.Tick(nowMs()+offsetMs, hints)
	var finished, seed []notifier.Transition
	for _, t := range trs {
		a.dirty[t.ID] = struct{}{}
		nt := notifier.Transition{ID: t.ID, From: t.From, To: t.To, Kind: t.Kind, Tool: t.Tool, IsRoot: t.IsRoot,
			LastActivityAt: t.LastActivityAt, MidTurn: t.MidTurn, Ts: math.NaN()}
		if t.To == "finished" || t.To == "attention" {
			nt.Label = a.label(t.ID)
			seed = append(seed, nt)
			if t.To == "attention" || t.From != "idle" {
				finished = append(finished, nt)
			}
		}
	}
	in := finished
	if silent {
		in = seed
	}
	for _, n := range a.notifier.Observe(in) {
		a.bus.Emit("notify", a.out(n))
	}
	a.flushDirty()
}

// ---- views -------------------------------------------------------------------------------------------------

func (a *App) statsNow() map[string]any {
	t := nowMs()
	if a.statsMemo == nil || t-a.statsMemoAt > 2000 {
		a.statsMemo, a.statsMemoAt = a.stats.Compute(t), t
	}
	return a.statsMemo
}

var offLive = func() map[string]any { return map[string]any{"state": "off", "lastOkAt": nil, "failures": 0} }

func (a *App) healthView() map[string]any {
	var ads []any
	if a.registry != nil {
		for _, h := range a.registry.Health() {
			id, _ := h["id"].(string)
			l, c := harnessMeta(id)
			if v, ok := h["label"].(string); ok && v != "" {
				l = v
			}
			if v, ok := h["color"].(string); ok && v != "" {
				c = v
			}
			h["label"], h["color"] = l, c
			ads = append(ads, h)
		}
	} else {
		counts := map[string]int{}
		for _, s := range a.store.List() {
			counts[s.Harness]++
		}
		for _, id := range harnessMetaOrder {
			l, c := harnessMeta(id)
			ads = append(ads, map[string]any{"id": id, "label": l, "color": c, "state": "ok", "reason": "demo data",
				"sessions": counts[id], "badLines": 0, "lastScanAt": nowMs()})
		}
	}
	progress := 1.0
	if a.registry != nil {
		progress = a.registry.Progress()
	}
	hist := map[string]any{"state": "off"}
	if a.history != nil {
		hist = a.history.Status()
	}
	t := nowMs()
	return a.out(map[string]any{
		"adapters": ads, "progress": progress, "ready": a.ready, "demo": a.o.Demo, "version": Version,
		"hidden":   map[string]any{"configured": 0, "warnings": []any{}},
		"history":  hist,
		"live":     map[string]any{"claude": offLive(), "codex": offLive(), "opencode-go": offLive()},
		"network":  map[string]any{"live": false, "prices": false, "status": false},
		"update":   map[string]any{"current": Version, "latest": nil, "url": nil, "newer": false},
		"claudeAuth": map[string]any{"enabled": false, "source": nil, "tokenState": nil, "lastRefreshAt": nil},
		"providerHealth": a.stats.ProviderHealth("d7", t),
		"uptimeMs":       t - a.started, "showPaths": a.o.ShowPaths, "serverTime": t,
	}).(map[string]any)
}

func (a *App) lockedHealth() any {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.healthView()
}

func (a *App) limitsView() any {
	if a.demoRun != nil {
		return a.out(a.demoRun.Limits(nowMs()))
	}
	return nil
}

func (a *App) saveHistory() {
	if a.history == nil || !a.ready {
		return
	}
	a.history.Save(history.Data{Stats: a.stats.ExportArchive(nowMs())})
}

// ---- timers ------------------------------------------------------------------------------------------------

func (a *App) startTimers() {
	every := func(d time.Duration, fn func()) {
		a.timersDone.Add(1)
		go func() {
			defer a.timersDone.Done()
			t := time.NewTicker(d)
			defer t.Stop()
			for {
				select {
				case <-a.stopTimers:
					return
				case <-t.C:
					func() {
						defer func() { _ = recover() }()
						fn()
					}()
				}
			}
		}()
	}
	every(time.Second, func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		if !a.closed {
			a.tickOnce(false, 0)
		}
	})
	every(5*time.Second, func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		if a.closed {
			return
		}
		sv := a.stats.Compute(nowMs())
		if s := jsonStr(sv); s != a.lastStats {
			a.lastStats = s
			a.bus.Emit("stats", a.statsPayload())
		}
		h := a.healthView()
		probe := make(map[string]any, len(h))
		for k, v := range h {
			probe[k] = v
		}
		probe["uptimeMs"], probe["serverTime"] = 0, 0
		if s := jsonStr(probe); s != a.lastHealth {
			a.lastHealth = s
			a.bus.Emit("health", h)
		}
		if l := a.limitsView(); l != nil {
			if s := jsonStr(l); s != a.lastLimits {
				a.lastLimits = s
				a.bus.Emit("limits", l)
			}
		}
	})
	if a.history != nil {
		every(10*time.Minute, func() {
			a.mu.Lock()
			defer a.mu.Unlock()
			if !a.closed {
				a.saveHistory()
			}
		})
	}
}

func (a *App) statsPayload() any {
	sv := a.statsNow()
	m := make(map[string]any, len(sv)+2)
	for k, v := range sv {
		m[k] = v
	}
	m["fallbackPriced"] = []any{}
	m["generatedAt"] = nowMs()
	return a.out(m)
}

// Close stops timers, the watcher, the demo and the server, and saves the history once more.
func (a *App) Close() {
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		return
	}
	a.closed = true
	a.mu.Unlock()
	close(a.stopTimers)
	a.timersDone.Wait()
	if a.demoRun != nil {
		a.demoRun.Stop()
	}
	if a.watcher != nil {
		a.watcher.Stop()
	}
	a.mu.Lock()
	a.saveHistory()
	a.mu.Unlock()
	if a.srv != nil {
		a.srv.Close()
	}
}

// Port the server listens on.
func (a *App) Port() int { return a.srv.Port }

var _ = url.Values{}

func jsonStr(v any) string {
	b, _ := server.JSON(v)
	return string(b)
}
