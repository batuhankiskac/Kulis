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
	"encoding/json"
	"errors"
	"maps"
	"math"
	"net/url"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/ctxwin"
	"kulis/internal/demo"
	"kulis/internal/event"
	"kulis/internal/hidden"
	"kulis/internal/history"
	"kulis/internal/insights"
	"kulis/internal/jsx"
	knet "kulis/internal/net"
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
	"kulis/internal/vault"
	"kulis/internal/waste"
	"kulis/internal/watcher"
)

// Version is the reported version. Release builds set it with -ldflags "-X kulis/internal/app.Version=<v>".
var Version = "0.1.0"

const pseudoSession = store.PseudoSession

// Options of Start (the subset of startApp options the CLI uses, plus test seams).
type Options struct {
	// LimitsOverridePath replaces ~/.config/kulis/limits.json; NoNetwork keeps every network feature off (tests).
	LimitsOverridePath string
	NoNetwork          bool
	// NetDoer replaces the HTTP client of every network feature (tests; nil = the real one).
	NetDoer     knet.Doer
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
	// OpenSQLite opens a database read-only (nil: defaultOpenSQLite).
	OpenSQLite func(path string) (*sql.DB, error)
}

// App is a running instance.
type App struct {
	o         Options
	mu        sync.Mutex
	closed    bool
	closeDone chan struct{} // closed when Close has finished
	ready     bool
	started   float64
	repo      string

	red         *redact.Redactor
	store       *store.Store
	stats       *stats.Stats
	bus         *server.Bus
	pricer      *pricing.Pricer
	table       *pricing.Table
	ctx         *ctxwin.Table
	notifier    *notifier.Notifier
	history     *history.History
	usage       *sessusage.Usage
	registry    *registry.Registry
	watcher     *watcher.Watcher
	demoRun     *demo.Demo
	demoHint    *hintMap
	srv         *server.Server
	x           *extras
	vault       *vault.Vault
	vaultRoot   string
	vaultReason string
	vaultWatch  *vault.Watcher
	setupMu     sync.Mutex
	setupCache  map[string]any
	setupAt     time.Time
	setupRun    chan struct{} // open while a setup read runs; nil = none
	setupStart  time.Time

	costByKey      map[string]costRec
	costBySession  map[string]*sessCost
	cacheByKey     map[string]cacheRec
	cacheBySession map[string]*cacheSess
	orphanUsage    map[string]event.Event
	orphanOrder    []string
	dirty          map[string]struct{}
	pendingLive    map[string]int

	statsMemoAt float64
	statsMemo   map[string]any

	scanMu       sync.Mutex
	scanRunning  bool
	scanPending  bool
	scanWaiters  []chan struct{}
	lastFullScan time.Time // only touched by pump (one at a time)
	scanDone     chan struct{}
	stopTimers   chan struct{}
	timersDone   sync.WaitGroup
	lastStats    string
	lastHealth   string
	lastLimits   string
	lw           *limitsWire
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
		if hasFiles(c) {
			return c
		}
	}
	if len(cands) > 0 {
		return cands[0]
	}
	return "."
}

// hasFiles tells whether dir holds the files the server needs at run time.
func hasFiles(dir string) bool {
	if st, err := os.Stat(filepath.Join(dir, "web", "index.html")); err != nil || st.IsDir() {
		return false
	}
	_, err := os.Stat(filepath.Join(dir, "pricing", "pricing.json"))
	return err == nil
}

func platform() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}

// givenMs keeps a time of 0 the user asked for: a zero field of store.Config means the default. The value next to zero
// compares with every age like 0 does.
func givenMs(v float64) float64 {
	if v == 0 {
		return -math.SmallestNonzeroFloat64
	}
	return v
}

// packageVersion is the version of package.json in a source checkout, else Version (a release build carries its own).
func packageVersion(repo string) string {
	var p struct {
		Version string `json:"version"`
	}
	if b, err := os.ReadFile(filepath.Join(repo, "package.json")); err == nil && json.Unmarshal(b, &p) == nil && p.Version != "" {
		return p.Version
	}
	return Version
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
	if o.RepoRoot == "" && !hasFiles(findRepo("")) {
		// Without them every page is "not found" and no usage has a price.
		return nil, errors.New("cannot find the web and pricing folders; they must stay next to the program")
	}
	a := &App{o: o, started: nowMs(), repo: findRepo(o.RepoRoot),
		costByKey: map[string]costRec{}, costBySession: map[string]*sessCost{}, cacheByKey: map[string]cacheRec{},
		cacheBySession: map[string]*cacheSess{}, orphanUsage: map[string]event.Event{},
		dirty: map[string]struct{}{}, pendingLive: map[string]int{}, statsMemoAt: math.Inf(-1),
		stopTimers: make(chan struct{}), closeDone: make(chan struct{}), demoHint: &hintMap{m: map[string]store.Hint{}}}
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
		cfg.IdleMs = givenMs(*o.IdleMs)
	}
	if o.FinishMs != nil {
		cfg.FinishMs = givenMs(*o.FinishMs)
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
		return a.openrouterFallback(model, provider)
	})
	a.notifier = notifier.New(notifier.Options{Notify: o.Notify && !o.Demo})
	a.usage = sessusage.New(240)
	var saved *historyState
	if !o.Demo && o.History {
		a.history = history.New(o.Home, nowMs)
		st := a.history.Load()
		saved = &st
	}
	a.initExtras(saved)
	a.initLimits(saved)
	a.initVault()
	if saved != nil {
		switch {
		case a.x.hiddenOn && saved.Stats != nil:
			a.stats.LoadArchive(hidden.FilterArchivedStats(saved.Stats, a.x.hidden))
		case saved.StatsRaw != nil:
			a.stats.LoadArchive(saved.StatsRaw)
		case saved.Stats != nil:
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
		a.seedDemoDiagnostics(nowMs())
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
		a.mu.Lock()
		a.store.HoldSpawnCap(true)
		a.holdUnplaced()
		a.mu.Unlock()
		a.runScan(true)
		a.mu.Lock()
		a.releaseUnplaced()
		linked := a.store.HoldSpawnCap(false)
		a.noteSessions(sortedKeys(linked))
		a.flushDirty()
		a.mu.Unlock()
		close(stop)
		debug.FreeOSMemory() // hand the scan's transient buffers back to the OS
		a.watcher.Start()
	}

	a.mu.Lock()
	a.tickOnce(true, 0)
	a.tickOnce(true, store.DefaultCfg.GraceMs+1)
	a.ready = true
	a.notifier.MarkReady()
	if a.lw.lim != nil {
		a.lw.lim.MarkReady() // calibration needs the full initial scan in the ledger
	}
	a.saveHistory()
	a.buildNetwork()
	if !a.o.Demo {
		a.checkPrices(nowMs())
		func() {
			defer func() { _ = recover() }()
			if l := a.limitsView(); l != nil {
				a.observeLimitAlerts(l)
			}
			a.x.budgetAl.Observe(a.budgetNow(), nowMs())
		}()
	}
	a.mu.Unlock()
	if a.vault != nil && !a.o.Demo {
		func() {
			defer func() { _ = recover() }()
			a.vaultWatch = vault.NewWatcher(vault.WatchOptions{Root: a.vaultRoot, Vault: a.vault, OnRev: func(p map[string]any) { a.bus.Emit("vault", p) }})
		}()
	}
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
	a.bus.Emit("patch", server.Patch{Sessions: all}) // under the lock: the watcher runs already and may send a newer one
	a.mu.Unlock()
	a.bus.Emit("health", a.lockedHealth())
	a.startTimers()
	a.startNetwork()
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

// fullScanEvery bounds how late a change is seen that the quick tick cannot notice (databases, resumed old sessions).
const fullScanEvery = 6 * time.Second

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
		held := a.holdNew()
		a.mu.Unlock()
		if !closed {
			// A quick tick covers the files agents are writing now; the full walk runs when a folder changed, when a
			// caller waits for it, and every fullScanEvery (walking every session folder each tick cost 15% CPU idle).
			if len(ws) > 0 || time.Since(a.lastFullScan) >= fullScanEvery || a.registry.ScanRecent(a.ingestLocked) {
				a.lastFullScan = time.Now()
				a.registry.Scan(nil, a.ingestLocked)
			}
		}
		if held {
			a.mu.Lock()
			a.releaseUnplaced()
			a.mu.Unlock()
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
	if a.x.hold != nil {
		evs = a.x.hold.pass(evs, a.x.hiddenSess)
	}
	a.ingest(evs)
}

func (a *App) out(v any) any { return a.red.Deep(v) }

// insightFields adds the optional conflicts/stuck flags.
func (a *App) insightFields(id string, f map[string]any) { a.insightFieldsX(id, f) }

type historyState = history.State

func headUnits(s string, n int) string { return jsx.Head(s, n) }

// ---- ingest ------------------------------------------------------------------------------------------------

func (a *App) ingest(events []event.Event) {
	if len(events) == 0 {
		return
	}
	events, newly := a.filterHidden(events)
	for _, id := range newly {
		a.purgeHidden(id)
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
	places := a.placesBefore(kept)
	changed := a.store.Apply(kept)
	for id := range changed {
		a.dirty[id] = struct{}{}
	}
	for sid, p := range places {
		if s := a.store.Get(sid); s != nil && s.Model != p.model {
			for _, c := range s.Children { // one without a model of its own shows this one
				if cs := a.store.Get(c); cs != nil && cs.Model == "" {
					a.dirty[c] = struct{}{}
				}
			}
		}
	}
	touched := map[string]bool{}
	at := make([]place, len(kept))          // where the session was at each event
	stuck := map[int]*insights.StuckState{} // as it was when the call was made, not at the end of the batch
	for i := range kept {
		if kept[i].Type != "limits" {
			at[i] = places.follow(&kept[i])
			a.observeEvent(&kept[i], at[i].cwd, touched)
		}
		if kept[i].Type == "usage" {
			if x := a.x.insights.Stuck(kept[i].SessionID, kept[i].Ts); x != nil {
				stuck[i] = x
			}
		}
	}
	for id := range touched {
		a.dirty[id] = struct{}{}
	}
	for i := range kept {
		ev := &kept[i]
		if ev.Type == "limits" {
			a.observeLimitsEvent(*ev)
			continue
		}
		if ev.Type != "usage" || ev.Tokens == nil {
			continue
		}
		u := *ev
		u.Cwd, u.Branch = at[i].cwd, at[i].branch
		a.applyUsageEvent(u, stuck[i])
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
	a.noteSessions(append(order, rest...))
	a.flushDirty()
}

// noteSessions passes changed sessions on to the parts that keep their own copy of the parent link and the times.
func (a *App) noteSessions(ids []string) {
	for _, id := range ids {
		s := a.store.Get(id)
		if s == nil {
			continue
		}
		a.x.insights.NoteParent(id, s.ParentID)
		proj := s.Project
		a.stats.UpsertSession(stats.SessionInfo{ID: s.ID, Harness: s.Harness, ParentID: s.ParentID, StartedAt: s.StartedAt, LastActivityAt: s.LastActivityAt, Project: &proj})
	}
}

// place is the folder and branch a session worked in at some point of its transcript ("" = not known), and its model
// before the batch.
type place struct{ cwd, branch, model string }

type places map[string]place

// placesBefore returns where the sessions of a batch were before it. Usage belongs to the folder and branch at its own
// point of the transcript: with the session's latest ones, a start (which reads a transcript in one batch) would move
// all earlier usage of a session to the branch it ended on. A session without a known place gets the first one that the
// batch names, for the usage before it (R101-B2).
func (a *App) placesBefore(events []event.Event) places {
	ps := places{}
	for i := range events {
		ev := &events[i]
		p, ok := ps[ev.SessionID]
		if !ok {
			p.branch = a.x.branchHints[ev.SessionID]
			if s := a.store.Get(ev.SessionID); s != nil {
				p.cwd, p.model = s.Cwd, s.Model
			}
		}
		if p.cwd == "" {
			p.cwd = ev.Cwd
		}
		if p.branch == "" {
			p.branch = ev.Branch
		}
		ps[ev.SessionID] = p
	}
	return ps
}

// follow moves on to ev and returns the place of its session there.
func (ps places) follow(ev *event.Event) place {
	p := ps[ev.SessionID]
	if ev.Cwd != "" {
		p.cwd = ev.Cwd
	}
	if ev.Branch != "" {
		p.branch = ev.Branch
	}
	ps[ev.SessionID] = p
	return p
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
			a.applyUsageEvent(ev, nil)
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
	a.notePriced(ev, model, provider, p)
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
	proj := a.projectOfUsage(&ev, s)
	u := stats.Usage{Key: ev.Key, Ts: ev.Ts, Harness: ev.Harness, Provider: provider, Model: model, Project: project,
		SessionID: ev.SessionID, Tokens: *ev.Tokens, ApiEquivalentUsd: p.Api, BilledUsd: p.Billed, DurationMs: ev.DurationMs,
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
	a.noteUsageLimits(ev, provider, p)
	func() {
		defer func() { _ = recover() }()
		var st *waste.Stuck
		if stuck != nil {
			since := stuck.Since
			st = &waste.Stuck{Reason: stuck.Reason, Since: &since}
		}
		o := waste.Obs{Key: ev.Key, Sid: ev.SessionID, Ts: ev.Ts, Harness: ev.Harness, Model: model, Provider: provider,
			Project: u.Project, Tokens: ev.Tokens, ApiEquivalentUsd: p.Api, BilledUsd: p.Billed, Basis: p.Basis,
			StopReason: ev.StopReason, ErrorStatus: ev.ErrorStatus, ErrorText: ev.ErrorText, Stuck: st}
		if !a.x.waste.Amend(o) {
			a.x.waste.Observe(o)
		}
	}()
	a.dirty[ev.SessionID] = struct{}{}
}

type priceResult struct {
	Api, Billed   *float64
	Basis, Source string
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
			if a.ready { // nothing is sent before that: the first scan would build every view many times
				sessions = append(sessions, a.sessionView(s))
			}
			a.noteArchive(s)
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
	// Most sessions of a hidden project were never listed or counted; for those the walks over all calls are left out
	// (R101-A4).
	_, used := a.costBySession[id]
	if used || a.store.Get(id) != nil {
		a.stats.ForgetSession(id)
	}
	a.store.Forget(id)
	a.usage.Forget(id)
	delete(a.costBySession, id)
	delete(a.cacheBySession, id)
	delete(a.dirty, id)
	a.statsMemo = nil
	a.forgetWaitingUsage(id, used)
	a.x.search.ForgetSession(id)
	a.x.archive.Forget(id)
	a.x.feed.ForgetSession(id)
	if used {
		a.x.waste.ForgetSession(id)
		// The list of models without a price sums the tokens per usage key (R99-C5).
		a.pricer.Forget(func(key string) bool { return a.costByKey[key].sid == id })
	}
	if _, ok := a.x.branchHints[id]; ok {
		delete(a.x.branchHints, id)
		a.x.branchOrder = slices.DeleteFunc(a.x.branchOrder, func(k string) bool { return k == id })
	}
	delete(a.x.projectBySid, id)
}

// forgetWaitingUsage drops the usage events of a forgotten session that wait for a price or for the parent's model:
// applied later, they would bring its cost back into every view (R97-A3).
func (a *App) forgetWaitingUsage(id string, used bool) {
	for k, ev := range a.orphanUsage {
		if ev.SessionID == id {
			delete(a.orphanUsage, k) // retryOrphans compacts orphanOrder
		}
	}
	if a.lw == nil {
		return
	}
	if !used {
		return
	}
	a.forgetSeenModels(id)
	a.lw.medianAt = math.Inf(-1) // the median counts the forgotten session's cost
	maps.DeleteFunc(a.lw.unpricedEvents, func(_ string, ev event.Event) bool { return ev.SessionID == id })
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
	if a.ready {
		func() {
			defer func() { _ = recover() }()
			a.x.wait.Observe(a.store.List(), nowMs())
		}()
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
	view := map[string]any{
		"adapters": ads, "progress": progress, "ready": a.ready, "demo": a.o.Demo, "version": Version,
		"history":        hist,
		"live":           a.liveHealth(),
		"network":        a.networkHealth(),
		"update":         a.updateHealth(),
		"claudeAuth":     a.claudeAuthHealth(),
		"providerHealth": a.stats.ProviderHealth("d7", t),
		"uptimeMs":       t - a.started, "showPaths": a.o.ShowPaths, "serverTime": t,
		"hidden": map[string]any{"configured": a.x.hidden.HiddenCount, "warnings": hiddenWarnings(a.x.hiddenCfg.Warnings)},
	}
	if s := a.setupForHealth(); s != nil {
		view["setup"] = s
	}
	return a.out(view).(map[string]any)
}

func (a *App) lockedHealth() any {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.healthView()
}

func (a *App) saveHistory() {
	if a.history == nil || !a.ready {
		return
	}
	defer func() { _ = recover() }()
	var st any = a.stats.ExportArchive(nowMs())
	if a.x.hiddenOn {
		st = hidden.FilterArchivedStats(st, a.x.hidden)
	}
	sessions := a.x.archive.ExportState()
	if a.x.hiddenOn && sessions != nil {
		sessions = hidden.FilterSessionArchive(sessions, a.x.hidden)
	}
	a.history.Save(history.Data{Stats: st, Limits: a.limitsState(), Net: a.netState(), Alerts: a.limitAlertsState(),
		Budget: a.x.budgetAl.ExportState(), Prices: a.x.priceWatch.ExportState(), LimitSamples: a.limitSamplesState(),
		Sessions: sessions, HasSessions: sessions != nil})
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
	every(5*time.Second, a.slowTick)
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

// slowTick sends statistics, health and limits when they have changed, and feeds what watches them. Every 5 s.
func (a *App) slowTick() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return
	}
	// The 2 s memo starts again here: a request may have filled it before the latest usage, and sending that one would
	// leave the clients behind until the next change (R100-C1).
	a.statsMemoAt = nowMs()
	a.statsMemo = a.stats.Compute(a.statsMemoAt)
	sv := a.statsMemo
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
	func() {
		defer func() { _ = recover() }()
		at := nowMs()
		a.x.feed.Observe(a.store.List(), at)
		if r, ok := a.statsNow()["records"].(map[string]any); ok {
			a.x.feed.ObserveRecords(r, at)
		}
	}()
	if l := a.limitsView(); l != nil {
		if a.limitsChanged(l) {
			a.bus.Emit("limits", l)
		}
		a.observeLimitAlerts(l)
	}
	func() {
		defer func() { _ = recover() }()
		a.x.budgetAl.Observe(a.budgetNow(), nowMs())
	}()
	if !a.o.Demo && nowMs()-a.x.lastPriceAt >= 300_000 {
		a.x.lastPriceAt = nowMs()
		a.checkPrices(nowMs())
	}
	a.refreshInsightFlags()
}

func (a *App) statsPayload() any {
	sv := a.statsNow()
	m := make(map[string]any, len(sv)+2)
	for k, v := range sv {
		m[k] = v
	}
	m["fallbackPriced"] = a.fallbackPricedView()
	m["generatedAt"] = nowMs()
	return a.out(m)
}

// Close stops timers, the watcher, the demo and the server, and saves the history once more.
//
// A second caller waits for the first: the window closing and a signal can come together, and whichever returns first
// ends the process, history save included.
func (a *App) Close() {
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		<-a.closeDone
		return
	}
	a.closed = true
	a.mu.Unlock()
	defer close(a.closeDone)
	close(a.stopTimers)
	a.timersDone.Wait()
	if a.demoRun != nil {
		a.demoRun.Stop()
	}
	if a.watcher != nil {
		a.watcher.Stop()
	}
	if a.vaultWatch != nil {
		a.vaultWatch.Stop()
	}
	a.mu.Lock()
	a.saveHistory()
	a.mu.Unlock()
	if a.srv != nil {
		a.srv.Close()
	}
	if a.lw != nil && a.lw.auth != nil {
		a.lw.auth.Close(tokenExchangeWait)
	}
}

// tokenExchangeWait bounds how long Close waits for a running Claude token refresh to be written back.
const tokenExchangeWait = 5 * time.Second

// Port the server listens on.
func (a *App) Port() int { return a.srv.Port }

var _ = url.Values{}

func jsonStr(v any) string {
	b, _ := server.JSON(v)
	return string(b)
}

func hiddenWarnings(w []string) []any {
	out := []any{}
	for i, s := range w {
		if i >= 10 {
			break
		}
		out = append(out, s)
	}
	return out
}
