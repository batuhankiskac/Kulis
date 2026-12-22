// Package registry is the sandboxed host for adapters (port of src/core/registry.js): it turns files on disk into
// NormalizedEvents. Adapters are pure parsers; this package owns all I/O around them (stat, tailer reads,
// read-only sqlite).
//
// Maintainer notes:
//   - Never panics to callers: every adapter call is wrapped with recover(). A failing adapter becomes
//     degraded {reason, since} and is skipped until its backoff expires (backoffMs doubling up to 8x).
//   - If an adapter's Parse panics, the file's tailer state is forgotten and it is re-read after the backoff;
//     replays are harmless because event keys are deterministic.
//   - Discovery is stat-based; a ref is re-processed only when (mtimeMs, size) changed. Files older than sinceMs
//     are ignored (the 30-day window).
//   - Scans are serialised. The first full scan drives Progress() from 0 to 1.
//   - Scan(paths, deliver) streams events per file batch through deliver (keeps memory flat on huge histories).
//   - Kind "json" refs are read whole (capped at 32 MiB) and handed to Parse as one record.
//   - SQLite sources: opened read-only through the injected opener, closed right after; a missing/corrupt db is
//     disabled (sticky), busy/locked errors are retried with exponential backoff.
//   - No network, never writes to agent directories.
package registry

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/safe"
	"kulis/internal/tailer"
)

const (
	day          = 86_400_000.0
	hintCacheMs  = 1000.0
	maxJSONBytes = 32 << 20
)

// Options configure the registry.
type Options struct {
	Env        adapters.Env
	Tailer     *tailer.Tailer
	OpenSQLite func(path string) (*sql.DB, error)
	Guard      func(path string) error
	SinceMs    float64 // default 30 days
	MaxDepth   int     // default 8
	MaxFiles   int     // default 20000
	BackoffMs  float64 // default 30000
	Now        func() float64
	IsBusy     func(error) bool
	IsDenied   func(error) bool
}

type fileEntry struct {
	mtimeMs      float64
	size         int64
	fileState    *adapters.FileState
	resetPending bool
}

type sqliteState struct {
	sig     string
	sigSet  bool
	cursor  any
	off     bool
	busy    int
	retryAt float64
	ino     string
	inoSet  bool
	birth   float64
	gen     int
}

type adapterState struct {
	ad            adapters.Adapter
	state         string
	reason        string
	reasonSet     bool
	since         float64
	sinceSet      bool
	degradedUntil float64
	failures      int
	sessions      map[string]struct{}
	badLines      int
	lastScanAt    float64
	lastScanSet   bool
	files         map[string]*fileEntry
	sqlite        map[string]*sqliteState
	recent        []adapters.SourceRef // files written shortly before the last full scan (see ScanRecent)
}

// Registry hosts the adapters.
type Registry struct {
	o           Options
	list        []*adapterState
	scanMu      sync.Mutex // one scan at a time
	mu          sync.Mutex // guards adapter state read by Health/Progress
	initialDone bool
	progress    float64
	failedNow   map[*adapterState]bool
	dirs        map[string]float64 // directory -> mtime at the last full scan (roots and folders of recent files)

	hintMu     sync.Mutex
	hintAt     float64
	hintVal    []adapters.LiveHint
	pendingAt  float64
	pendingVal []adapters.PendingStart
}

// New creates a registry over the given adapters.
func New(list []adapters.Adapter, o Options) *Registry {
	if o.SinceMs == 0 {
		o.SinceMs = 30 * day
	}
	if o.MaxDepth == 0 {
		o.MaxDepth = 8
	}
	if o.MaxFiles == 0 {
		o.MaxFiles = 20000
	}
	if o.BackoffMs == 0 {
		o.BackoffMs = 30000
	}
	if o.Now == nil {
		o.Now = func() float64 { return float64(time.Now().UnixMilli()) }
	}
	r := &Registry{o: o, hintAt: math.Inf(-1), pendingAt: math.Inf(-1)}
	for _, ad := range list {
		if ad == nil {
			continue
		}
		r.list = append(r.list, &adapterState{
			ad: ad, state: "absent", reason: "not scanned yet", reasonSet: true,
			sessions: map[string]struct{}{}, files: map[string]*fileEntry{}, sqlite: map[string]*sqliteState{},
		})
	}
	return r
}

func (r *Registry) env() adapters.Env {
	e := r.o.Env
	e.Now = r.o.Now()
	return e
}

// waiting: a backoff deadline never lies more than 8 x backoffMs ahead; one further ahead was set before the clock
// stepped back and is due now.
func (r *Registry) waiting(until, t float64) bool {
	return until > t && until-t <= float64(r.o.BackoffMs*8)
}

func errMsg(v any) string {
	s := fmt.Sprint(v)
	if e, ok := v.(error); ok {
		s = e.Error()
	}
	if len(s) > 200 {
		s = s[:200]
	}
	if s == "" {
		s = "unknown error"
	}
	return s
}

// degrade takes r.mu itself.
func (r *Registry) degrade(a *adapterState, reason string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.failedNow[a] = true
	t := r.o.Now()
	if a.state != "degraded" {
		a.since = t
		a.sinceSet = true
	}
	a.failures++
	a.state = "degraded"
	a.reason = reason
	a.reasonSet = true
	a.degradedUntil = t + float64(r.o.BackoffMs*math.Min(8, math.Pow(2, float64(a.failures-1))))
}

// call runs fn and converts a panic into an error.
func call(fn func()) (err error) {
	defer func() {
		if v := recover(); v != nil {
			err = errors.New(errMsg(v))
		}
	}()
	fn()
	return nil
}

// mtimeMs is Node's stat.mtimeMs to the last bit: adapters use it as an event time that is compared with others.
func mtimeMs(fi fs.FileInfo) float64 { return safe.MtimeMs(fi) }

type workItem struct {
	a   *adapterState
	ref adapters.SourceRef
	st  fs.FileInfo
}

const (
	groupEventsMax = 20_000    // events of one session held back until all of its files are read
	groupBytesMax  = 512 << 10 // above this the small files of a session (its settings) are read first; less text than this never makes groupEventsMax events (R100-A1)
)

// bySession puts the files of one session next to each other, at the place of the first one. Some agents keep the
// folder and the model of a session in another file than its messages. The Node reference applies a whole scan at once;
// here the files are streamed, and usage read before its model or folder stayed unpriced and without a project, and a
// session was listed before the file that hides it was read (R99-C3).
func bySession(plans []workItem) [][]workItem {
	type key struct {
		a    *adapterState
		hint string
	}
	at := make(map[key]int, len(plans))
	groups := make([][]workItem, 0, len(plans))
	for _, it := range plans {
		k := key{it.a, it.ref.SessionHint}
		if i, ok := at[k]; ok && k.hint != "" {
			groups[i] = append(groups[i], it)
			continue
		}
		at[k] = len(groups)
		groups = append(groups, []workItem{it})
	}
	for _, g := range groups {
		if len(g) < 2 {
			continue
		}
		var n int64
		for _, it := range g {
			n += it.st.Size()
		}
		if n > groupBytesMax {
			sort.SliceStable(g, func(i, j int) bool { return g[i].st.Size() < g[j].st.Size() })
		}
	}
	return groups
}

// locked runs fn under r.mu. Only the scan writes adapter state; everything Health reads is written through this. It is
// held for the assignment only, never during I/O, parsing or delivery (the app calls Health with its own lock held).
func (r *Registry) locked(fn func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	fn()
}

func (r *Registry) noteSessions(a *adapterState, evs []event.Event) {
	r.locked(func() {
		for i := range evs {
			if evs[i].SessionID != "" {
				a.sessions[evs[i].SessionID] = struct{}{}
			}
		}
	})
}

func (r *Registry) addBadLines(a *adapterState, n int) {
	if n > 0 {
		r.locked(func() { a.badLines += n })
	}
}

func (r *Registry) forgetFile(a *adapterState, p string) {
	delete(a.files, p)
	if r.o.Tailer != nil {
		r.o.Tailer.Forget(p)
	}
}

func (r *Registry) plan(a *adapterState, hint map[string]bool, cutoff float64) []workItem {
	var det adapters.Detect
	if err := call(func() { det = a.ad.Detect(r.env()) }); err != nil {
		r.degrade(a, "detect failed: "+err.Error())
		return nil
	}
	if det.State == "" {
		det = adapters.Detect{State: "unknown-format", Reason: "detect returned nothing"}
	}
	wasDegraded := a.state == "degraded"
	r.locked(func() {
		if !wasDegraded || det.State == "absent" {
			a.state, a.reason, a.reasonSet = det.State, det.Reason, true
		}
		if det.State == "absent" {
			a.sinceSet = false
			a.failures = 0
		}
	})
	if det.State == "absent" {
		for p := range a.files {
			r.forgetFile(a, p)
		}
		return nil
	}
	var refs []adapters.SourceRef
	if err := call(func() {
		refs = a.ad.Discover(r.env(), adapters.DiscoverOpts{SinceMs: r.o.SinceMs, MaxDepth: r.o.MaxDepth, MaxFiles: r.o.MaxFiles})
	}); err != nil {
		r.degrade(a, "discover failed: "+err.Error())
		return nil
	}
	if wasDegraded {
		r.locked(func() {
			a.state, a.reason, a.reasonSet = det.State, det.Reason, true
			a.sinceSet = false
		})
	}
	if len(refs) > r.o.MaxFiles {
		refs = refs[:r.o.MaxFiles]
	}
	var items []workItem
	seen := map[string]bool{}
	if hint == nil {
		a.recent = a.recent[:0]
		// A file created between Discover and this stamp waits for the next full scan.
		_ = call(func() {
			for _, root := range a.ad.Roots(r.env()) {
				r.stampDir(root)
			}
		})
	}
	for _, ref := range refs {
		if ref.Path == "" {
			continue
		}
		seen[ref.Path] = true
		if hint != nil && !hint[ref.Path] {
			continue
		}
		st, err := os.Stat(ref.Path)
		if err != nil {
			r.forgetFile(a, ref.Path)
			continue
		}
		if hint == nil && mtimeMs(st) >= r.o.Now()-recentMs {
			a.recent = append(a.recent, ref)
			r.stampDir(filepath.Dir(ref.Path))
		}
		known := a.files[ref.Path]
		if known != nil && known.mtimeMs == mtimeMs(st) && known.size == st.Size() {
			continue
		}
		if known == nil && mtimeMs(st) < cutoff {
			continue
		}
		items = append(items, workItem{a, ref, st})
	}
	if hint == nil {
		for p := range a.files {
			if !seen[p] {
				r.forgetFile(a, p)
			}
		}
	} else {
		for p := range hint {
			if _, ok := a.files[p]; ok && !seen[p] {
				r.forgetFile(a, p)
			}
		}
	}
	return items
}

func readJSONCapped(p string) ([]byte, error) {
	f, err := openRO(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !safe.IsRegular(st) {
		return nil, errors.New("not a file")
	}
	if st.Size() > maxJSONBytes {
		return nil, errors.New("too large")
	}
	return io.ReadAll(io.LimitReader(f, maxJSONBytes))
}

// processItem reads and parses one work item, delivering events per tailer batch.
func (r *Registry) processItem(it workItem, deliver func([]event.Event)) {
	a := it.a
	ad := a.ad
	entry := a.files[it.ref.Path]
	if entry == nil {
		entry = &fileEntry{fileState: &adapters.FileState{}}
		a.files[it.ref.Path] = entry
	}
	failed := false
	parse := func(recs []adapters.Record) {
		if failed {
			return
		}
		unknownBefore := entry.fileState.Unknown
		var evs []event.Event
		err := call(func() {
			evs = ad.Parse(it.ref, recs, &adapters.ParseCtx{Now: r.o.Now(), MtimeMs: mtimeMs(it.st), Size: it.st.Size(), FileState: entry.fileState})
		})
		if err != nil {
			failed = true // the file is forgotten below: here the tailer may still be inside Read, holding its lock
			r.degrade(a, "parse failed: "+err.Error())
			return
		}
		r.addBadLines(a, entry.fileState.Unknown-unknownBefore)
		r.noteSessions(a, evs)
		if len(evs) > 0 {
			deliver(evs)
		}
	}
	switch it.ref.Kind {
	case "jsonl":
		for n := 0; ; n++ {
			gotRecords := false
			res, err := r.o.Tailer.Read(it.ref.Path, func(recs []adapters.Record, reset bool) {
				if reset {
					entry.resetPending = true
				}
				if entry.resetPending && len(recs) > 0 {
					entry.fileState = &adapters.FileState{}
					entry.resetPending = false
				}
				gotRecords = gotRecords || len(recs) > 0
				parse(recs)
			})
			if err != nil {
				// Denied path or I/O error: skip this file for now (retry on the next change).
				r.forgetFile(a, it.ref.Path)
				return
			}
			if failed {
				r.forgetFile(a, it.ref.Path)
				return
			}
			if res.Reset {
				entry.resetPending = entry.resetPending || !gotRecords
			}
			r.addBadLines(a, res.BadLines)
			if !gotRecords && entry.resetPending {
				return // empty reset: keep the old state until the re-read brings lines
			}
			if !gotRecords && n == 0 && !res.More {
				// Nothing new: still give stateful adapters an empty parse (JS calls parse with []).
				parse(nil)
			}
			if !res.More || (n > 0 && res.Reset) {
				break
			}
		}
	case "json":
		var recs []adapters.Record
		err := func() error {
			if r.o.Guard != nil {
				if err := r.o.Guard(it.ref.Path); err != nil {
					return err
				}
			}
			if it.st.Size() > maxJSONBytes {
				return errors.New("too large")
			}
			b, err := readJSONCapped(it.ref.Path)
			if err != nil {
				return err
			}
			if !json.Valid(b) {
				return errors.New("bad json")
			}
			recs = []adapters.Record{{Raw: b}}
			return nil
		}()
		if err != nil {
			if r.o.IsDenied != nil && r.o.IsDenied(err) {
				delete(a.files, it.ref.Path)
				return
			}
			r.addBadLines(a, 1)
		}
		if entry.resetPending {
			if len(recs) == 0 {
				return
			}
			entry.fileState = &adapters.FileState{}
			entry.resetPending = false
		}
		parse(recs)
	default:
		parse(nil)
	}
	if failed {
		r.forgetFile(a, it.ref.Path)
		return
	}
	entry.mtimeMs = mtimeMs(it.st)
	entry.size = it.st.Size()
}

func (r *Registry) scanSQLite(a *adapterState, deliver func([]event.Event)) {
	src, ok := a.ad.(adapters.SQLite)
	if !ok || a.state == "absent" || r.o.OpenSQLite == nil {
		return
	}
	var paths []string
	if err := call(func() { paths = src.SQLitePaths(r.env(), r.o.Now()-r.o.SinceMs) }); err != nil {
		return
	}
	for _, p := range paths {
		if p == "" {
			continue
		}
		ss := a.sqlite[p]
		if ss == nil {
			ss = &sqliteState{}
			a.sqlite[p] = ss
		}
		if ss.off || r.waiting(ss.retryAt, r.o.Now()) {
			continue
		}
		r.readOneDB(a, src, p, ss, deliver)
	}
}

func (r *Registry) readOneDB(a *adapterState, src adapters.SQLite, p string, ss *sqliteState, deliver func([]event.Event)) {
	var db *sql.DB
	defer func() {
		if db != nil {
			db.Close()
		}
	}()
	err := func() (err error) {
		defer func() {
			if v := recover(); v != nil {
				err = errors.New(errMsg(v))
			}
		}()
		if r.o.Guard != nil {
			if err := r.o.Guard(p); err != nil {
				return err
			}
		}
		main, err := os.Stat(p)
		if err != nil {
			return errSkip
		}
		if !safe.IsRegular(main) {
			return errSkip // SQLite opens in blocking mode: a FIFO here would hang every later scan
		}
		walSig := ""
		if wal, err := os.Stat(p + "-wal"); err == nil {
			walSig = fmt.Sprintf("%v:%d", mtimeMs(wal), wal.Size())
		}
		sig := fmt.Sprintf("%v:%d:%s", mtimeMs(main), main.Size(), walSig)
		if ss.sigSet && sig == ss.sig {
			return errSkip
		}
		// A database deleted and created again (new inode) starts its rowids over: reset the cursor.
		id, birth := fileIdentity(p, main)
		if ss.inoSet && id != "" && (id != ss.ino || (birth != 0 && ss.birth != 0 && birth != ss.birth)) {
			ss.cursor = nil
			ss.gen++
		}
		if id != "" {
			ss.ino, ss.inoSet = id, true
		}
		if birth != 0 {
			ss.birth = birth
		}
		db, err = r.o.OpenSQLite(p)
		if err != nil {
			return err
		}
		evs, next, err := src.SQLiteRead(db, ss.cursor, p, ss.gen)
		if err != nil {
			return err
		}
		if next == nil {
			next = ss.cursor
		}
		a1, _ := json.Marshal(next)
		a0, _ := json.Marshal(ss.cursor)
		moved := string(a1) != string(a0)
		ss.cursor = next
		if moved {
			ss.sigSet = false
		} else {
			ss.sig, ss.sigSet = sig, true
		}
		ss.busy = 0
		r.noteSessions(a, evs)
		if len(evs) > 0 {
			deliver(evs)
		}
		return nil
	}()
	if err == nil || err == errSkip {
		return
	}
	if r.o.IsBusy != nil && r.o.IsBusy(err) {
		ss.busy++
		ss.retryAt = r.o.Now() + float64(r.o.BackoffMs*math.Min(8, math.Pow(2, float64(ss.busy-1))))
	} else {
		ss.off = true
	}
}

var errSkip = errors.New("skip")

// runPlans reads the planned files, one session after the other. The events of a session with several files arrive
// together.
func (r *Registry) runPlans(plans []workItem, progress bool, deliver func([]event.Event)) {
	done := 0
	for _, group := range bySession(plans) {
		out := deliver
		var held []event.Event
		if len(group) > 1 {
			out = func(evs []event.Event) {
				held = append(held, evs...)
				if len(held) > groupEventsMax {
					deliver(held)
					held = nil
				}
			}
		}
		for _, it := range group {
			r.mu.Lock()
			a := it.a
			if !(a.state == "degraded" && r.waiting(a.degradedUntil, r.o.Now())) {
				r.mu.Unlock()
				r.processItem(it, out)
				r.mu.Lock()
			}
			done++
			if progress {
				r.progress = float64(done) / float64(len(plans))
			}
			r.mu.Unlock()
		}
		if len(held) > 0 {
			deliver(held)
		}
	}
}

// Scan runs one scan (full when paths is nil) and streams events through deliver. Serialised.
func (r *Registry) Scan(paths []string, deliver func([]event.Event)) {
	r.scanMu.Lock()
	defer r.scanMu.Unlock()
	var hint map[string]bool
	if paths != nil && len(paths) > 0 {
		hint = map[string]bool{}
		for _, p := range paths {
			hint[p] = true
		}
	}
	safeDeliver := func(evs []event.Event) {
		_ = call(func() { deliver(evs) })
	}
	cutoff := r.o.Now() - r.o.SinceMs
	r.mu.Lock()
	r.failedNow = map[*adapterState]bool{}
	ran := map[*adapterState]bool{}
	isInitial := !r.initialDone && hint == nil
	if isInitial {
		r.progress = 0
	}
	r.mu.Unlock()
	var plans []workItem
	if hint == nil {
		r.dirs = map[string]float64{}
	}
	for _, a := range r.list {
		if a.state == "degraded" && r.waiting(a.degradedUntil, r.o.Now()) {
			continue
		}
		ran[a] = true
		plans = append(plans, r.plan(a, hint, cutoff)...)
	}

	r.runPlans(plans, isInitial, safeDeliver)
	for _, a := range r.list {
		r.mu.Lock()
		skip := a.state == "degraded" && r.waiting(a.degradedUntil, r.o.Now())
		r.mu.Unlock()
		if !skip {
			r.scanSQLite(a, safeDeliver)
		}
	}
	r.mu.Lock()
	for a := range ran {
		if !r.failedNow[a] {
			a.failures = 0
		}
	}
	t := r.o.Now()
	for _, a := range r.list {
		if !(a.state == "degraded" && r.waiting(a.degradedUntil, t)) {
			a.lastScanAt, a.lastScanSet = t, true
		}
	}
	if isInitial {
		r.initialDone = true
		r.progress = 1
	}
	r.mu.Unlock()
}

// recentMs: a file written within this window is checked on every quick tick.
const recentMs = 15 * 60_000

func dirMtime(p string) float64 {
	st, err := os.Stat(p)
	if err != nil {
		return -1
	}
	return mtimeMs(st)
}

func (r *Registry) stampDir(p string) {
	if _, ok := r.dirs[p]; !ok {
		r.dirs[p] = dirMtime(p)
	}
}

// ScanRecent is the cheap tick between full scans: it stats only the files written in the last recentMs and reads
// what was appended. It walks no directory. It returns true when a watched directory (an adapter root or the folder
// of a recent file) changed, i.e. a file was added or removed and a full Scan is due now. Files that were quiet for
// longer, databases and deeper new folders wait for the caller's periodic full Scan, which stays the source of truth.
func (r *Registry) ScanRecent(deliver func([]event.Event)) bool {
	r.scanMu.Lock()
	defer r.scanMu.Unlock()
	for d, m := range r.dirs {
		if dirMtime(d) != m {
			return true
		}
	}
	safeDeliver := func(evs []event.Event) {
		_ = call(func() { deliver(evs) })
	}
	var plans []workItem
	for _, a := range r.list {
		from := len(plans)
		r.mu.Lock()
		skip := a.state == "absent" || a.state == "degraded"
		r.mu.Unlock()
		if skip {
			continue
		}
		for _, ref := range a.recent {
			st, err := os.Stat(ref.Path)
			if err != nil {
				return true
			}
			if known := a.files[ref.Path]; known != nil && known.mtimeMs == mtimeMs(st) && known.size == st.Size() {
				continue
			}
			plans = append(plans, workItem{a, ref, st})
		}
		// The newest file first, as Discover lists them: a.recent has the order of the last full scan (R99-C3).
		items := plans[from:]
		sort.SliceStable(items, func(i, j int) bool {
			if x, y := mtimeMs(items[i].st), mtimeMs(items[j].st); x != y {
				return x > y
			}
			return items[i].ref.Path < items[j].ref.Path
		})
	}
	r.runPlans(plans, false, safeDeliver)
	return false
}

// Progress of the initial scan in [0,1]; 1 afterwards.
func (r *Registry) Progress() float64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.progress
}

func (r *Registry) safeReadJSON(p string) []byte {
	if r.o.Guard != nil {
		if err := r.o.Guard(p); err != nil {
			return nil
		}
	}
	st, err := os.Stat(p)
	if err != nil || !safe.IsRegular(st) || st.Size() > 65536 {
		return nil
	}
	b, err := readJSONCapped(p) // re-checks the opened file, so a FIFO swapped in after the stat never blocks
	if err != nil || !json.Valid(b) {
		return nil
	}
	return b
}

// LiveHints returns the liveness registry entries of every adapter (cached for 1 s).
func (r *Registry) LiveHints() []adapters.LiveHint {
	r.hintMu.Lock()
	defer r.hintMu.Unlock()
	t := r.o.Now()
	if t-r.hintAt < hintCacheMs {
		return r.hintVal
	}
	var out []adapters.LiveHint
	for _, a := range r.list {
		lh, ok := a.ad.(adapters.LiveHinter)
		r.mu.Lock()
		absent := a.state == "absent"
		r.mu.Unlock()
		if !ok || absent {
			continue
		}
		_ = call(func() {
			for _, h := range lh.LiveHints(r.env(), r.safeReadJSON) {
				if h.SessionID != "" {
					out = append(out, h)
				}
			}
		})
	}
	r.hintAt, r.hintVal = t, out
	return out
}

// PendingStarts lists agent processes that run but have written no transcript yet (cached for 1 s).
func (r *Registry) PendingStarts() []adapters.PendingStart {
	r.hintMu.Lock()
	defer r.hintMu.Unlock()
	t := r.o.Now()
	if t-r.pendingAt < hintCacheMs {
		return r.pendingVal
	}
	var out []adapters.PendingStart
	for _, a := range r.list {
		ps, ok := a.ad.(adapters.PendingStarter)
		r.mu.Lock()
		absent := a.state == "absent"
		r.mu.Unlock()
		if !ok || absent {
			continue
		}
		_ = call(func() {
			for _, p := range ps.PendingStarts(r.env(), r.safeReadJSON) {
				if p.Pid > 0 && !math.IsNaN(p.StartedAt) && !math.IsInf(p.StartedAt, 0) {
					p.Harness = a.ad.ID()
					out = append(out, p)
				}
			}
		})
	}
	r.pendingAt, r.pendingVal = t, out
	return out
}

// Health returns one JSON view per adapter.
func (r *Registry) Health() []map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]map[string]any, 0, len(r.list))
	for _, a := range r.list {
		state, reason, reasonSet := a.state, a.reason, a.reasonSet // only the scan writes the adapter's own state
		if !a.lastScanSet && state != "degraded" {
			var d adapters.Detect
			if call(func() { d = a.ad.Detect(r.env()) }) == nil && d.State != "" {
				state, reason, reasonSet = d.State, d.Reason, true
			}
		}
		h := map[string]any{
			"id": a.ad.ID(), "label": a.ad.Label(), "color": a.ad.Color(), "state": state,
			"sessions": len(a.sessions), "badLines": a.badLines, "lastScanAt": nil,
		}
		if c := a.ad.Confidence(); c != "" {
			h["confidence"] = c
		}
		if a.lastScanSet {
			h["lastScanAt"] = a.lastScanAt
		}
		if reasonSet {
			h["reason"] = reason
		}
		if a.sinceSet {
			h["since"] = a.since
		}
		out = append(out, h)
	}
	return out
}

// Roots lists the directories to watch.
func (r *Registry) Roots() []string {
	seen := map[string]bool{}
	var out []string
	for _, a := range r.list {
		_ = call(func() {
			for _, p := range a.ad.Roots(r.env()) {
				if !seen[p] {
					seen[p] = true
					out = append(out, p)
				}
			}
		})
	}
	sort.Strings(out)
	return out
}
