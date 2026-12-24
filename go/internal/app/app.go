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
//
// So a method of App that touches this state runs with a.mu held by its caller (or in Start before the server listens,
// when nothing else runs yet). The exceptions say "Takes a.mu" in their comment and must be called without it: they are
// where a goroutine enters (receive, the timers, the network parts, the routes). Work that can block (the network, the
// vault, the setup files, a scan) is done without a.mu.
package app

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/user"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/budget"
	"kulis/internal/costs"
	"kulis/internal/ctxwin"
	"kulis/internal/dayfeed"
	"kulis/internal/harness"
	"kulis/internal/hidden"
	"kulis/internal/hiding"
	"kulis/internal/history"
	"kulis/internal/insights"
	"kulis/internal/jsx"
	knet "kulis/internal/net"
	"kulis/internal/notifier"
	"kulis/internal/ordmap"
	"kulis/internal/pricewatch"
	"kulis/internal/pricing"
	"kulis/internal/project"
	"kulis/internal/redact"
	"kulis/internal/registry"
	"kulis/internal/repocommits"
	"kulis/internal/search"
	"kulis/internal/server"
	"kulis/internal/sessionarchive"
	"kulis/internal/sessusage"
	"kulis/internal/stats"
	"kulis/internal/store"
	"kulis/internal/testhealth"
	"kulis/internal/toolhealth"
	"kulis/internal/vault"
	"kulis/internal/waiting"
	"kulis/internal/waste"
	"kulis/internal/workflowruns"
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
	mu        sync.Mutex // see "Concurrency" above
	closed    bool
	closeDone chan struct{} // closed when Close has finished
	ready     bool
	started   float64
	repo      string
	version   string
	failed    sync.Map // the parts that guard has reported

	red      *redact.Redactor
	bus      *server.Bus
	srv      *server.Server
	notifier *notifier.Notifier
	history  *history.History
	registry *registry.Registry
	scans    scanQueue
	hide     *hiding.Gate

	store       *store.Store
	dirty       map[string]struct{} // sessions to send with the next patch
	pendingLive map[string]int      // started agents without a transcript yet
	perSession  []sessionForgetter

	stats       *stats.Stats
	statsMemoAt float64
	statsMemo   map[string]any
	usage       *sessusage.Usage
	costs       *costs.Ledger
	pricer      *pricing.Pricer
	table       *pricing.Table
	prices      *priceState
	priceWatch  *pricewatch.Watch
	ctx         *ctxwin.Table
	limits      *limitState
	net         *network
	budgetCfg   budget.LoadResult
	budgetAl    *budget.Alerts

	insights *insights.Insights
	flagMemo map[string]string // the insight fields of a session as they were last sent
	search   *search.Search
	runs     *workflowruns.Runs
	tools    *toolhealth.Health
	tests    *testhealth.Health
	waste    *waste.Tracker
	wait     *waiting.Tracker
	feed     *dayfeed.Feed
	commits  *repocommits.Commits
	archive  *sessionarchive.Archive

	resolver     *project.Resolver
	projectBySid map[string]projCache
	branchHints  ordmap.Map[string, string]

	vault       *vault.Vault
	vaultRoot   string
	vaultReason string
	vaultWatch  *vault.Watcher
	setup       setupCell

	stopTimers chan struct{}
	timersDone sync.WaitGroup
	lastStats  string // as slowTick sent them last
	lastHealth string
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
		projectBySid: map[string]projCache{}, flagMemo: map[string]string{},
		stopTimers: make(chan struct{}), closeDone: make(chan struct{})}
	a.version = packageVersion(a.repo)
	a.src = liveSource{a}
	if o.Demo {
		a.src = newDemoSource(a)
	}
	a.setup.read = func() (rows map[string]any) {
		a.try("setup status", func() { rows = a.src.setup() })
		return rows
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
	a.initTrackers(saved)
	a.initLimits(saved)
	a.prices = &priceState{fallbackSet: map[seenModel]bool{}}
	a.initNetwork(saved)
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
	if a.limits.ledger != nil {
		a.limits.ledger.MarkReady() // calibration needs the full initial scan in the ledger
	}
	a.saveHistory()
	a.buildLive()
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

// initTrackers builds what observeEvent and the timers feed, with the state saved for it. The gate comes before the
// rest of the saved state is used: nothing hidden may come back from it.
func (a *App) initTrackers(saved history.State) {
	clock := jsx.NowMs
	a.insights = insights.New(insights.Options{Now: clock, Alert: a.alertNote, Shorten: a.red.Path, Label: a.label})
	a.search = search.New(search.Options{Now: clock, Redact: func(t string) string { return a.red.StrN(t, searchTextMax) }})
	a.resolver = project.New(project.Options{Env: harness.Env{Home: a.o.Home, Platform: jsx.Platform(), Now: jsx.NowMs()}, Now: clock, NoFsAccess: a.o.Demo})
	a.runs = workflowruns.New(workflowruns.Options{Now: clock})
	a.tests = testhealth.New(testhealth.Options{Now: clock})
	a.waste = waste.New(waste.Options{Now: clock})
	a.wait = waiting.New(waiting.Options{Now: clock})
	a.feed = dayfeed.New(dayfeed.Options{Now: clock})
	a.commits = repocommits.New(repocommits.Options{Now: clock})
	a.archive = sessionarchive.New(sessionarchive.Options{Now: clock})
	a.hide = a.newGate(a.src.hidden())
	for k, v := range saved.Sections {
		saved.Sections[k] = a.hide.Scrub(k, v)
	}
	a.budgetCfg = a.src.budget()
	a.tools = toolhealth.New(toolhealth.Options{Now: clock, TrackSessions: a.hide.Active()})
	if st := saved.Sections["sessions"]; st != nil {
		a.archive.LoadState(st)
	}
	a.priceWatch = pricewatch.New(pricewatch.Options{State: saved.Sections["prices"]})
	a.budgetAl = budget.NewAlerts(budget.AlertsOptions{Alert: a.alertNote, Now: clock, State: saved.Sections["budget"], Hidden: a.hide.IsHiddenArchiveName})
}

func (a *App) newGate(cfg hidden.LoadResult) *hiding.Gate {
	return hiding.New(hiding.Options{Config: cfg, Home: a.o.Home, Resolver: a.resolver, Store: a.store, Settled: a.noteSessions})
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
	if a.net.auth != nil {
		a.net.auth.Close(tokenExchangeWait)
	}
}

// tokenExchangeWait bounds how long Close waits for a running Claude token refresh to be written back.
const tokenExchangeWait = 5 * time.Second

// Port the server listens on.
func (a *App) Port() int { return a.srv.Port }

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

func jsonStr(v any) string {
	b, _ := jsx.Stringify(v)
	return string(b)
}
