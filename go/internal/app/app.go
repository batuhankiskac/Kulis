// Package app is the composition root: adapters -> registry -> store/stats/pricing -> server.
//
// Invariants:
//   - Read-only toward agent data: every transcript read goes through the tailer (guarded by safe.AssertReadable);
//     sqlite is opened read-only. Kulis' only write is internal/history (never in demo mode).
//   - Every outbound payload passes through the redactor (a.out, applied where data leaves, not in the views). Only the
//     routes marked raw in the route table bypass it.
//   - Usage events feed store tokens, stats buckets and cost bookkeeping with the same key, replace-by-key.
//   - No notification fires before the first full scan finished (notifier.MarkReady), and only finishes of
//     sessions this process saw active (from != "idle").
//   - Demo mode loads no adapters, touches no home file, scans nothing and keeps no history.
//
// Concurrency: one mutex (a.mu) guards all app state. The scan goroutine, the demo ticker, the timers and the HTTP
// handlers each take it around their work. Bus emits never block (SSE clients have bounded queues).
package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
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
	"kulis/internal/costs"
	"kulis/internal/ctxwin"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/hiding"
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
)

// Version is the version of a build without a package.json next to it (see packageVersion). Release builds set it with -ldflags "-X kulis/internal/app.Version=<v>".
var Version = "0.1.0"

// Options of Start (the subset of startApp options the CLI uses, plus test seams).
type Options struct {
	// NoNetwork keeps every network feature off (tests).
	NoNetwork bool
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
	// OnFailure is told once about each part that failed inside, by its name (see App.guard).
	OnFailure func(part string)
	// Adapters replaces the adapter list (tests). Nil = the built-in list.
	Adapters []adapters.Adapter
	// RepoRoot is where web/ and pricing/ live. "" = found next to the executable or the working directory.
	RepoRoot string
}

// App is a running instance.
type App struct {
	o         Options
	src       source
	mu        sync.Mutex
	closed    bool
	closeDone chan struct{} // closed when Close has finished
	ready     bool
	started   float64
	repo      string
	version   string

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

	costs       *costs.Ledger
	hide        *hiding.Gate
	dirty       map[string]struct{}
	pendingLive map[string]int
	perSession  []sessionForgetter
	failed      sync.Map // the parts that guard has reported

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
	if o.Demo {
		o.Notify, o.History = false, false // nothing invented reaches the desktop or the history file
	}
	a := &App{o: o, started: jsx.NowMs(), repo: findRepo(o.RepoRoot),
		dirty: map[string]struct{}{}, pendingLive: map[string]int{}, statsMemoAt: math.Inf(-1),
		stopTimers: make(chan struct{}), closeDone: make(chan struct{})}
	a.version = packageVersion(a.repo)
	a.src = liveSource{a}
	if o.Demo {
		a.src = newDemoSource(a)
	}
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
	a.table = pricing.Load(filepath.Join(a.repo, "pricing", "pricing.json"), a.src.userFile("pricing.json"))
	a.ctx = ctxwin.Load(filepath.Join(a.repo, "pricing", "context.json"), a.src.userFile("context.json"))
	a.pricer = pricing.NewPricer(a.table, a.src.fallbackPrice)
	a.costs = costs.New(a.pricer.Forget) // the list of models without a price sums the tokens per usage key (R99-C5)
	a.notifier = notifier.New(notifier.Options{Notify: o.Notify})
	a.usage = sessusage.New(240)
	var saved history.State
	if o.History {
		a.history = history.New(o.Home, jsx.NowMs)
		saved = a.history.Load()
	}
	a.initExtras(saved)
	a.initLimits(saved)
	a.vault, a.vaultRoot, a.vaultReason = a.src.vault()
	a.perSession = a.sessionParts()
	if saved.StatsRaw != nil && !a.hide.Active() {
		a.stats.LoadArchive(saved.StatsRaw)
	} else if st := saved.Sections["stats"]; st != nil {
		a.stats.LoadArchive(st)
	}
	a.store.OnChange(func(ids map[string]struct{}) {
		for id := range ids {
			a.dirty[id] = struct{}{}
		}
	})

	a.src.load()

	srv, err := server.Start(server.Options{Port: o.Port, WebRoot: filepath.Join(a.repo, "web"), API: a.api(), Bus: a.bus})
	if err != nil {
		return nil, err
	}
	a.srv = srv
	if o.OnListening != nil {
		o.OnListening(srv.Port)
	}

	a.src.scan()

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
	a.mu.Unlock()
	a.src.run()
	a.mu.Lock()
	all := make([]map[string]any, 0)
	for _, s := range a.store.List() {
		all = append(all, a.sessionView(s))
	}
	a.emitPatch(all) // under the lock: rescans run already and may send a newer one
	a.mu.Unlock()
	a.sendHealth()
	a.startTimers()
	a.startNetwork()
	return a, nil
}

func (a *App) setupRegistry() {
	vars := map[string]string{}
	for _, k := range harness.EnvVarNames() {
		if v := os.Getenv(k); v != "" {
			vars[k] = v
		}
	}
	env := harness.Env{Home: a.o.Home, Platform: platform(), Vars: vars, Now: jsx.NowMs()}
	list := a.o.Adapters
	if list == nil {
		list = builtinAdapters()
	}
	guard := func(adapterID, p string) error { return safe.AssertReadable(adapterID, p, env) }
	a.registry = registry.New(list, registry.Options{
		Env: env, Tailer: tailer.New(tailer.Options{Guard: guard}), Guard: guard, OpenSQLite: defaultOpenSQLite,
	})
}

// firstScan reads everything there is, then starts the periodic rescan.
func (a *App) firstScan() {
	stop := make(chan struct{})
	go func() {
		t := time.NewTicker(500 * time.Millisecond)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-t.C:
				a.sendHealth()
			}
		}
	}()
	a.mu.Lock()
	a.store.HoldSpawnCap(true)
	a.hide.BeginScan(true)
	a.mu.Unlock()
	a.runScan(true)
	a.mu.Lock()
	a.ingest(a.hide.EndScan())
	linked := a.store.HoldSpawnCap(false)
	a.noteSessions(slices.Sorted(maps.Keys(linked)))
	a.flushDirty()
	a.mu.Unlock()
	close(stop)
	debug.FreeOSMemory() // hand the scan's transient buffers back to the OS
	a.every(scanEvery, func() { a.runScan(false) })
}

// scanEvery is the pace of the periodic rescan. There is no file watching: discovery only stats and the tailer reads only
// appended bytes, so a short interval is as live without OS-specific watch APIs or another dependency. A tick that comes
// while a scan runs merges into one follow-up scan.
const scanEvery = 1500 * time.Millisecond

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
		later := a.ready && !closed
		if later { // the first scan is held as a whole, see Start
			a.hide.BeginScan(false)
		}
		a.mu.Unlock()
		if !closed {
			// A quick tick covers the files agents are writing now; the full walk runs when a folder changed, when a
			// caller waits for it, and every fullScanEvery (walking every session folder each tick cost 15% CPU idle).
			if len(ws) > 0 || time.Since(a.lastFullScan) >= fullScanEvery || a.registry.ScanRecent(a.ingestLocked) {
				a.lastFullScan = time.Now()
				a.registry.Scan(nil, a.ingestLocked)
			}
		}
		if later {
			a.mu.Lock()
			if rest := a.hide.EndScan(); !a.closed {
				a.ingest(rest)
			}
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
	a.ingest(evs)
}

// out is the redactor. Views are built from raw values; every way out of the process applies it once: the route wrapper
// (App.handler), emit and emitPatch.
func (a *App) out(v any) any { return a.red.Deep(v) }

// emit sends one event to the connected clients.
func (a *App) emit(typ string, payload any) { a.bus.Emit(typ, a.out(payload)) }

// emitPatch sends changed sessions, and the ids of removed ones (redacted like the id in a session, or a client would
// not find the row).
func (a *App) emitPatch(sessions []map[string]any, removed ...string) {
	p := server.Patch{}
	for _, s := range sessions {
		p.Sessions = append(p.Sessions, a.out(s).(map[string]any))
	}
	for _, id := range removed {
		p.Removed = append(p.Removed, a.out(id).(string))
	}
	a.bus.Emit("patch", p)
}

// ---- ingest ------------------------------------------------------------------------------------------------

func (a *App) ingest(events []event.Event) {
	if len(events) == 0 {
		return
	}
	events, newly := a.hide.Pass(events)
	for _, id := range newly {
		a.dropSession(id)
	}
	kept := events[:0:0]
	for _, ev := range events {
		if ev.SessionID != event.PseudoSession {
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
	a.retryNoModel()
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
			p.branch, _ = a.x.branchHints.Get(ev.SessionID)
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
	case model != "" && pr.Basis == "unpriced" && a.lw.openrouter != nil:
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
		if !a.x.waste.Amend(o) {
			a.x.waste.Observe(o)
		}
	})
	a.dirty[ev.SessionID] = struct{}{}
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
		a.emitPatch(sessions)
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
		id := p.Harness + ":start:" + strconv.Itoa(p.Pid) + ":" + jsx.NumString(p.StartedAt)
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
		a.dropSession(id)
	}
	if len(events) > 0 {
		a.ingest(events)
	}
}

// sessionForgetter is a part that keeps something about single sessions.
type sessionForgetter interface{ ForgetSession(id string) }

// sessionParts lists every part with a memory of single sessions; one that is not here would go on naming a hidden
// session (TestDroppedSessionLeavesNoTrace). Each tells itself, cheaply, whether it knows the session: most sessions of a
// hidden project were never listed or counted (R101-A4).
func (a *App) sessionParts() []sessionForgetter {
	x := a.x
	return []sessionForgetter{a.stats, a.store, a.usage, a.costs, a.lw, a.hide, x.insights, x.search, x.runs, x.tools, x.tests,
		x.waste, x.wait, x.feed, x.archive}
}

// dropSession takes a session out of every part and view: one that is hidden after all, or a start that is over.
func (a *App) dropSession(id string) {
	known := a.store.Get(id) != nil
	for _, p := range a.perSession {
		a.forget(p, id)
	}
	delete(a.dirty, id)
	delete(a.x.flagMemo, id)
	delete(a.x.projectBySid, id)
	a.x.branchHints.Delete(id)
	a.statsMemo = nil
	// During the first scan too when it was listed: a client that connected meanwhile shows it already, and the full
	// list sent at the end only adds sessions.
	if a.ready || known {
		a.emitPatch(nil, id)
	}
}

// forget: a part that fails must not keep the others from forgetting the session, nor the clients from being told.
func (a *App) forget(p sessionForgetter, id string) {
	defer a.guard(p)
	p.ForgetSession(id)
}

func (a *App) tickOnce(silent bool, offsetMs float64) {
	trs := a.store.Tick(jsx.NowMs()+offsetMs, a.src.hints())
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
		a.emit("notify", n)
	}
	if a.ready {
		a.try("waiting", func() { a.x.wait.Observe(a.store.List(), jsx.NowMs()) })
	}
	a.flushDirty()
}

// ---- views -------------------------------------------------------------------------------------------------

func (a *App) statsNow() map[string]any {
	t := jsx.NowMs()
	if a.statsMemo == nil || t-a.statsMemoAt > 2000 {
		a.statsMemo, a.statsMemoAt = a.stats.Compute(t), t
	}
	return a.statsMemo
}

func (a *App) healthView() map[string]any {
	ads, progress := a.src.health()
	hist := map[string]any{"state": "off"}
	if a.history != nil {
		hist = a.history.Status()
	}
	t := jsx.NowMs()
	view := map[string]any{
		"adapters": ads, "progress": progress, "ready": a.ready, "demo": a.o.Demo, "version": a.version,
		"history":        hist,
		"live":           a.liveHealth(),
		"network":        a.networkHealth(),
		"update":         a.updateHealth(),
		"claudeAuth":     a.claudeAuthHealth(),
		"providerHealth": a.stats.ProviderHealth("d7", t),
		"uptimeMs":       t - a.started, "showPaths": a.o.ShowPaths, "serverTime": t,
		"hidden": a.hide.Health(),
	}
	if s := a.setupForHealth(); s != nil {
		view["setup"] = s
	}
	return view
}

func (a *App) sendHealth() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.emit("health", a.healthView())
}

func (a *App) saveHistory() {
	if a.history == nil || !a.ready {
		return
	}
	defer a.guard("history")
	sections := []history.Section{ // in the order of the file; each is read where its part is built
		{Key: "stats", Value: a.stats.ExportArchive(jsx.NowMs())},
		{Key: "limits", Value: a.lw.lim.ExportState()},
		{Key: "net", Value: a.netState()},
		{Key: "alerts", Value: a.lw.al.ExportState()},
		{Key: "budget", Value: a.x.budgetAl.ExportState()},
		{Key: "prices", Value: a.x.priceWatch.ExportState()},
		{Key: "limitSamples", Value: a.lw.hist.ExportState()},
		{Key: "sessions", Value: a.x.archive.ExportState()},
	}
	for i, s := range sections {
		sections[i].Value = a.hide.Scrub(s.Key, s.Value)
	}
	a.history.Save(sections...)
}

// ---- failures ---------------------------------------------------------------------------------------------------

// guard, deferred, ends a panic in one part of the work, so that the rest goes on. The first one of each part is
// reported by name: never with the panic itself, which can quote a transcript or a path. part is a name, or the part.
func (a *App) guard(part any) {
	if recover() == nil {
		return
	}
	name, ok := part.(string)
	if !ok {
		name = fmt.Sprintf("%T", part)
	}
	if _, again := a.failed.LoadOrStore(name, true); !again && a.o.OnFailure != nil {
		a.o.OnFailure(name)
	}
}

// try runs fn under guard.
func (a *App) try(part string, fn func()) {
	defer a.guard(part)
	fn()
}

// ---- timers ------------------------------------------------------------------------------------------------

// every runs fn each d until Close, which waits for a running one. A panic in fn does not end the timer.
func (a *App) every(d time.Duration, fn func()) {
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
					defer a.guard("a timer")
					fn()
				}()
			}
		}
	}()
}

func (a *App) startTimers() {
	a.every(time.Second, func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		if !a.closed {
			a.tickOnce(false, 0)
		}
	})
	a.every(5*time.Second, a.slowTick)
	if a.history != nil {
		a.every(10*time.Minute, func() {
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
	a.statsMemoAt = jsx.NowMs()
	a.statsMemo = a.stats.Compute(a.statsMemoAt)
	sv := a.statsMemo
	if s := jsonStr(sv); s != a.lastStats {
		a.lastStats = s
		a.emit("stats", a.statsPayload())
	}
	h := a.healthView()
	probe := make(map[string]any, len(h))
	for k, v := range h {
		probe[k] = v
	}
	probe["uptimeMs"], probe["serverTime"] = 0, 0
	if s := jsonStr(probe); s != a.lastHealth {
		a.lastHealth = s
		a.emit("health", h)
	}
	at := jsx.NowMs()
	a.x.feed.Observe(a.store.List(), at)
	if r, ok := sv["records"].(map[string]any); ok {
		a.x.feed.ObserveRecords(r, at)
	}
	if l := a.limitsView(); l != nil {
		if a.limitsChanged(l) {
			a.emit("limits", l)
		}
		a.lw.al.Observe(l)
	}
	a.try("budget", func() { a.x.budgetAl.Observe(a.budgetNow(), jsx.NowMs()) })
	a.refreshInsightFlags()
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

// Close stops the timers and rescans, the demo and the server, and saves the history once more.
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
	a.src.stop()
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

func jsonStr(v any) string {
	b, _ := jsx.Stringify(v)
	return string(b)
}
