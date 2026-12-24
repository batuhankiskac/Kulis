package app

import (
	"database/sql"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"runtime/debug"
	"slices"
	"strconv"
	"sync"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/adapters/agy"
	"kulis/internal/adapters/amp"
	"kulis/internal/adapters/claude"
	"kulis/internal/adapters/cline"
	"kulis/internal/adapters/codex"
	"kulis/internal/adapters/copilot"
	"kulis/internal/adapters/droid"
	"kulis/internal/adapters/gemini"
	"kulis/internal/adapters/goose"
	"kulis/internal/adapters/kilo"
	"kulis/internal/adapters/omp"
	"kulis/internal/adapters/opencode"
	"kulis/internal/adapters/pi"
	"kulis/internal/adapters/qwen"
	"kulis/internal/adapters/roo"
	"kulis/internal/adapters/vibe"
	"kulis/internal/event"
	"kulis/internal/harness"
	"kulis/internal/jsx"
	"kulis/internal/registry"
	"kulis/internal/safe"
	"kulis/internal/store"
	"kulis/internal/tailer"

	// modernc.org/sqlite is a pure-Go SQLite driver (no cgo, so the binary cross-compiles); omp's agent.db and the
	// other sqlite-backed harnesses are opened through it, read-only.
	_ "modernc.org/sqlite"
)

func (a *App) setupRegistry() {
	vars := map[string]string{}
	for _, k := range harness.EnvVarNames() {
		if v := os.Getenv(k); v != "" {
			vars[k] = v
		}
	}
	env := harness.Env{Home: a.o.Home, Platform: jsx.Platform(), Vars: vars, Now: jsx.NowMs()}
	list := a.o.Adapters
	if list == nil {
		list = builtinAdapters()
	}
	guard := func(adapterID, p string) error { return safe.AssertReadable(adapterID, p, env) }
	a.registry = registry.New(list, registry.Options{
		Env: env, Tailer: tailer.New(tailer.Options{Guard: guard}), Guard: guard, OpenSQLite: defaultOpenSQLite,
	})
}

// builtinAdapters is the list of shipped adapters, in display order.
func builtinAdapters() []adapters.Adapter {
	return []adapters.Adapter{claude.New(), omp.New(), codex.New(), vibe.New(), agy.New(), pi.New(), qwen.New(), gemini.New(),
		copilot.New(), droid.New(), amp.New(), opencode.New(), kilo.New(), goose.New(), cline.New(), roo.New()}
}

// defaultOpenSQLite opens a database strictly read-only (mode=ro, no shared cache, query-only).
func defaultOpenSQLite(p string) (*sql.DB, error) {
	sp := filepath.ToSlash(p)
	if len(sp) > 0 && sp[0] != '/' {
		sp = "/" + sp // Windows drive paths: file:///C:/...
	}
	u := url.URL{Scheme: "file", Path: sp}
	q := url.Values{}
	q.Set("mode", "ro")
	q.Add("_pragma", "query_only(1)")
	q.Add("_pragma", "busy_timeout(200)")
	u.RawQuery = q.Encode()
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	return db, nil
}

// firstScan reads everything there is, then starts the periodic rescan. Takes a.mu.
func (a *App) firstScan() {
	stop := make(chan struct{})
	go a.loop(stop, 500*time.Millisecond, a.sendHealth)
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

// scanQueue is the state of runScan and pump.
type scanQueue struct {
	mu       sync.Mutex
	running  bool
	pending  bool
	waiters  []chan struct{}
	lastFull time.Time // only touched by pump (one at a time)
}

// runScan runs one registry scan at a time; requests that arrive meanwhile merge into one follow-up scan.
// wait=true blocks until a scan that started after the call has finished. Takes a.mu.
func (a *App) runScan(wait bool) {
	a.scans.mu.Lock()
	var ch chan struct{}
	if wait {
		ch = make(chan struct{})
		a.scans.waiters = append(a.scans.waiters, ch)
	}
	a.scans.pending = true
	if a.scans.running {
		a.scans.mu.Unlock()
		if ch != nil {
			<-ch
		}
		return
	}
	a.scans.running = true
	a.scans.mu.Unlock()
	go a.pump()
	if ch != nil {
		<-ch
	}
}

// fullScanEvery bounds how late a change is seen that the quick tick cannot notice (databases, resumed old sessions).
const fullScanEvery = 6 * time.Second

// pump runs the scans that were asked for, one after the other. Takes a.mu around what is not reading files.
func (a *App) pump() {
	for {
		a.scans.mu.Lock()
		if !a.scans.pending {
			a.scans.running = false
			a.scans.mu.Unlock()
			return
		}
		a.scans.pending = false
		ws := a.scans.waiters
		a.scans.waiters = nil
		a.scans.mu.Unlock()
		a.mu.Lock()
		closed := a.closed
		later := a.ready && !closed
		if later { // the first scan is held as a whole, see firstScan
			a.hide.BeginScan(false)
		}
		a.mu.Unlock()
		if !closed {
			// A quick tick covers the files agents are writing now; the full walk runs when a folder changed, when a
			// caller waits for it, and every fullScanEvery (walking every session folder each tick cost 15% CPU idle).
			if len(ws) > 0 || time.Since(a.scans.lastFull) >= fullScanEvery || a.registry.ScanRecent(a.receive) {
				a.scans.lastFull = time.Now()
				a.registry.Scan(nil, a.receive)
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
