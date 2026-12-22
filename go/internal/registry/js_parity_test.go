package registry

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/safe"
	"kulis/internal/tailer"
)

// Ports of test/registry.test.js (AC8/AC9): the registry's behaviour around adapters that throw, vanish or return
// junk, the scan window and caps, incremental reads, and the hint/health views.

const (
	jsDay = 86_400_000.0
	jsNow = 1_800_000_000_000.0
)

// fkAdapter is a configurable jsonl adapter: one session event per record, session id taken from {"sid":...}.
type fkAdapter struct {
	id, label, color string
	dir              string
	detect           func() adapters.Detect
	discover         func(adapters.DiscoverOpts) []adapters.SourceRef
	roots            func() []string
	liveHints        func() []adapters.LiveHint
	pending          func() []adapters.PendingStart
	parsePanic       bool
	opts             []adapters.DiscoverOpts
	discovers        int
}

func (f *fkAdapter) ID() string         { return f.id }
func (f *fkAdapter) Label() string      { return f.label }
func (f *fkAdapter) Color() string      { return f.color }
func (f *fkAdapter) Confidence() string { return "" }
func (f *fkAdapter) Roots(adapters.Env) []string {
	if f.roots != nil {
		return f.roots()
	}
	return []string{f.dir}
}
func (f *fkAdapter) Detect(adapters.Env) adapters.Detect {
	if f.detect != nil {
		return f.detect()
	}
	return adapters.Detect{State: "ok"}
}
func (f *fkAdapter) Discover(_ adapters.Env, o adapters.DiscoverOpts) []adapters.SourceRef {
	f.discovers++
	f.opts = append(f.opts, o)
	if f.discover != nil {
		return f.discover(o)
	}
	names, _ := filepath.Glob(filepath.Join(f.dir, "*.jsonl"))
	sort.Strings(names)
	var out []adapters.SourceRef
	for _, n := range names {
		out = append(out, adapters.SourceRef{Path: n, Kind: "jsonl"})
	}
	return out
}
func (f *fkAdapter) Parse(ref adapters.SourceRef, recs []adapters.Record, ctx *adapters.ParseCtx) []event.Event {
	if f.parsePanic {
		panic("boom")
	}
	var out []event.Event
	for _, r := range recs {
		var o struct {
			Sid string `json:"sid"`
		}
		if json.Unmarshal(r.Raw, &o) != nil || o.Sid == "" {
			ctx.FileState.Unknown++
			continue
		}
		out = append(out, event.Event{Key: ref.Path + o.Sid, SessionID: o.Sid, Harness: f.id, Type: "session", Ts: jsNow})
	}
	return out
}
func (f *fkAdapter) LiveHints(adapters.Env, adapters.ReadJSON) []adapters.LiveHint {
	if f.liveHints == nil {
		return nil
	}
	return f.liveHints()
}
func (f *fkAdapter) PendingStarts(adapters.Env, adapters.ReadJSON) []adapters.PendingStart {
	if f.pending == nil {
		return nil
	}
	return f.pending()
}

func jsWrite(t *testing.T, dir, name string, ageMs float64, sids ...string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	var b []byte
	for _, s := range sids {
		b = append(b, fmt.Sprintf("{\"sid\":%q}\n", s)...)
	}
	if err := os.WriteFile(p, b, 0o600); err != nil {
		t.Fatal(err)
	}
	jsTouch(t, p, ageMs)
	return p
}

func jsTouch(t *testing.T, p string, ageMs float64) {
	t.Helper()
	tm := time.UnixMilli(int64(jsNow - ageMs))
	if err := os.Chtimes(p, tm, tm); err != nil {
		t.Fatal(err)
	}
}

func jsAppend(t *testing.T, p string, sid string) {
	t.Helper()
	f, err := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(f, "{\"sid\":%q}\n", sid)
	f.Close()
}

func jsReg(list []adapters.Adapter, o Options) *Registry {
	if o.Tailer == nil {
		o.Tailer = tailer.New(tailer.Options{})
	}
	if o.Now == nil {
		o.Now = func() float64 { return jsNow }
	}
	return New(list, o)
}

func jsScan(r *Registry, paths []string) []string {
	var ids []string
	r.Scan(paths, func(evs []event.Event) {
		for _, e := range evs {
			ids = append(ids, e.SessionID)
		}
	})
	return ids
}

func jsHas(ids []string, id string) bool {
	for _, x := range ids {
		if x == id {
			return true
		}
	}
	return false
}

func jsHealth(r *Registry, id string) map[string]any {
	for _, h := range r.Health() {
		if h["id"] == id {
			return h
		}
	}
	return nil
}

func TestThrowingAdapterIsDegradedAndOthersContinue(t *testing.T) {
	d := t.TempDir()
	jsWrite(t, d, "a.jsonl", 0, "s1")
	good := &fkAdapter{id: "good", label: "Good", color: "#0f0", dir: d}
	bad := &fkAdapter{id: "bad", label: "Bad", color: "#f00", dir: d,
		detect:   func() adapters.Detect { panic("boom") },
		discover: func(adapters.DiscoverOpts) []adapters.SourceRef { panic("boom") }}
	r := jsReg([]adapters.Adapter{bad, good}, Options{})
	ids := jsScan(r, nil)
	if !jsHas(ids, "s1") {
		t.Fatalf("the good adapter produced %v", ids)
	}
	hb, hg := jsHealth(r, "bad"), jsHealth(r, "good")
	if hb["state"] != "degraded" {
		t.Fatalf("bad: %v", hb)
	}
	if reason, _ := hb["reason"].(string); reason == "" {
		t.Errorf("degraded without a reason: %v", hb)
	}
	if _, ok := hb["since"].(float64); !ok {
		t.Errorf("degraded without since: %v", hb)
	}
	if hg["state"] != "ok" {
		t.Errorf("good: %v", hg)
	}
}

func TestDegradedAdapterBacksOffThenRetries(t *testing.T) {
	now := jsNow
	ad := &fkAdapter{id: "flaky", label: "F", color: "#111", dir: t.TempDir(),
		discover: func(adapters.DiscoverOpts) []adapters.SourceRef { panic("nope") }}
	r := jsReg([]adapters.Adapter{ad}, Options{BackoffMs: 30_000, Now: func() float64 { return now }})
	jsScan(r, nil)
	after1 := ad.discovers
	if after1 < 1 {
		t.Fatal("discover never ran")
	}
	now += 5_000
	jsScan(r, nil)
	if ad.discovers != after1 {
		t.Fatalf("retried inside the backoff window (%d -> %d)", after1, ad.discovers)
	}
	now += 31_000
	jsScan(r, nil)
	if ad.discovers <= after1 {
		t.Fatal("not retried after the backoff")
	}
}

func TestBackoffDoublesUpToEightTimes(t *testing.T) {
	now := jsNow
	ad := &fkAdapter{id: "flaky", label: "F", color: "#111", dir: t.TempDir(),
		discover: func(adapters.DiscoverOpts) []adapters.SourceRef { panic("nope") }}
	r := jsReg([]adapters.Adapter{ad}, Options{BackoffMs: 1000, Now: func() float64 { return now }})
	// failure n waits backoff*2^(n-1), capped at 8x: 1s, 2s, 4s, 8s, 8s
	for i, wait := range []float64{1000, 2000, 4000, 8000, 8000} {
		before := ad.discovers
		jsScan(r, nil)
		if ad.discovers != before+1 {
			t.Fatalf("failure %d: discover did not run", i+1)
		}
		now += wait - 1
		jsScan(r, nil)
		if ad.discovers != before+1 {
			t.Fatalf("failure %d: retried 1 ms before the backoff ended", i+1)
		}
		now += 1
	}
}

func TestDegradedAdapterRecoversWhenItWorksAgain(t *testing.T) {
	d := t.TempDir()
	jsWrite(t, d, "a.jsonl", 0, "s1")
	now := jsNow
	fail := true
	ad := &fkAdapter{id: "rec", label: "R", color: "#222", dir: d}
	ad.discover = func(o adapters.DiscoverOpts) []adapters.SourceRef {
		if fail {
			panic("x")
		}
		return []adapters.SourceRef{{Path: filepath.Join(d, "a.jsonl"), Kind: "jsonl"}}
	}
	r := jsReg([]adapters.Adapter{ad}, Options{BackoffMs: 1000, Now: func() float64 { return now }})
	jsScan(r, nil)
	if s := r.Health()[0]["state"]; s != "degraded" {
		t.Fatalf("state %v", s)
	}
	fail = false
	now += 2000
	ids := jsScan(r, nil)
	h := r.Health()[0]
	if h["state"] != "ok" || !jsHas(ids, "s1") {
		t.Fatalf("after recovery: %v %v", h, ids)
	}
	if _, has := h["since"]; has {
		t.Errorf("a recovered adapter keeps since: %v", h)
	}
}

func TestHealthReportsTheFullView(t *testing.T) {
	d := t.TempDir()
	p := jsWrite(t, d, "a.jsonl", 0, "s1", "s2")
	f, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString("garbage line\n")
	f.Close()
	jsTouch(t, p, 0) // the append moved the mtime to the real clock: back inside the fixed-clock window
	r := jsReg([]adapters.Adapter{&fkAdapter{id: "one", label: "ONE", color: "#abcdef", dir: d}}, Options{})
	if v := r.Health()[0]["lastScanAt"]; v != nil {
		t.Fatalf("lastScanAt before a scan = %v", v)
	}
	jsScan(r, nil)
	h := r.Health()[0]
	if h["id"] != "one" || h["label"] != "ONE" || h["color"] != "#abcdef" || h["state"] != "ok" || h["sessions"] != 2 || h["lastScanAt"] != jsNow {
		t.Fatalf("health: %v", h)
	}
	if n, _ := h["badLines"].(int); n < 1 {
		t.Fatalf("badLines = %v", h["badLines"])
	}
}

func TestAbsentAdapterReportsAbsent(t *testing.T) {
	ad := &fkAdapter{id: "gone", label: "G", color: "#222", dir: t.TempDir(),
		detect: func() adapters.Detect { return adapters.Detect{State: "absent"} }}
	r := jsReg([]adapters.Adapter{ad}, Options{})
	if ids := jsScan(r, nil); len(ids) != 0 {
		t.Fatalf("events from an absent adapter: %v", ids)
	}
	if ad.discovers != 0 {
		t.Error("an absent adapter was walked")
	}
	if h := r.Health()[0]; h["state"] != "absent" || h["sessions"] != 0 {
		t.Fatalf("health: %v", h)
	}
}

func TestMalformedAdapterOutputNeverThrows(t *testing.T) {
	d := t.TempDir()
	jsWrite(t, d, "a.jsonl", 0, "s1")
	ad := &fkAdapter{id: "weird", label: "W", color: "#333", dir: d}
	ad.discover = func(adapters.DiscoverOpts) []adapters.SourceRef {
		return []adapters.SourceRef{
			{}, {Path: ""}, {Path: filepath.Join(d, "missing.jsonl"), Kind: "jsonl"}, {Path: filepath.Join(d, "a.jsonl"), Kind: "nonsense"},
			{Path: d, Kind: "jsonl"}, // a directory where a file is expected
		}
	}
	r := jsReg([]adapters.Adapter{ad}, Options{})
	jsScan(r, nil)
	jsScan(r, nil)
	_ = r.Health()
	// A nil adapter in the list is skipped.
	r2 := jsReg([]adapters.Adapter{nil, ad}, Options{})
	jsScan(r2, nil)
	if len(r2.Health()) != 1 {
		t.Fatalf("health rows: %d", len(r2.Health()))
	}
}

func TestInitialScanIgnoresFilesOlderThanTheWindow(t *testing.T) {
	d := t.TempDir()
	jsWrite(t, d, "fresh.jsonl", 1*jsDay, "fresh")
	jsWrite(t, d, "old.jsonl", 45*jsDay, "old")
	ids := jsScan(jsReg([]adapters.Adapter{&fkAdapter{id: "w", label: "w", dir: d}}, Options{}), nil)
	if !jsHas(ids, "fresh") || jsHas(ids, "old") {
		t.Fatalf("default 30 day window: %v", ids)
	}
}

func TestSinceMsOverridesTheWindow(t *testing.T) {
	d := t.TempDir()
	jsWrite(t, d, "a.jsonl", 3*jsDay, "a")
	jsWrite(t, d, "b.jsonl", 10*jsDay, "b")
	ids := jsScan(jsReg([]adapters.Adapter{&fkAdapter{id: "w", label: "w", dir: d}}, Options{SinceMs: 5 * jsDay}), nil)
	if !jsHas(ids, "a") || jsHas(ids, "b") {
		t.Fatalf("5 day window: %v", ids)
	}
}

func TestProgressIsMonotonicFromZeroToOne(t *testing.T) {
	d := t.TempDir()
	for i := 0; i < 60; i++ {
		jsWrite(t, d, fmt.Sprintf("f%02d.jsonl", i), 0, fmt.Sprintf("s%d", i))
	}
	r := jsReg([]adapters.Adapter{&fkAdapter{id: "p", label: "p", dir: d}}, Options{})
	if r.Progress() != 0 {
		t.Fatalf("progress before the scan = %v", r.Progress())
	}
	stop, done := make(chan struct{}), make(chan []float64)
	go func() {
		var seen []float64
		for {
			select {
			case <-stop:
				done <- seen
				return
			default:
				seen = append(seen, r.Progress())
			}
		}
	}()
	jsScan(r, nil)
	close(stop)
	seen := append(<-done, r.Progress())
	for i, x := range seen {
		if x < 0 || x > 1 || (i > 0 && x < seen[i-1]) {
			t.Fatalf("progress sample %d = %v after %v", i, x, seen[:i])
		}
	}
	if r.Progress() != 1 {
		t.Fatalf("progress after the scan = %v", r.Progress())
	}
}

func TestScanWithPathsReadsOnlyThoseFilesIncrementally(t *testing.T) {
	d := t.TempDir()
	a := jsWrite(t, d, "a.jsonl", 0, "a")
	b := jsWrite(t, d, "b.jsonl", 0, "b")
	r := jsReg([]adapters.Adapter{&fkAdapter{id: "inc", label: "inc", dir: d}}, Options{})
	jsScan(r, nil)
	jsAppend(t, a, "a2")
	jsAppend(t, b, "b2")
	if ids := jsScan(r, []string{a}); fmt.Sprint(ids) != "[a2]" {
		t.Fatalf("hinted scan: %v", ids)
	}
	// b2 was not read by the hinted scan: the next full scan brings it.
	if ids := jsScan(r, nil); fmt.Sprint(ids) != "[b2]" {
		t.Fatalf("full scan after a hinted one: %v", ids)
	}
}

func TestFullScanReturnsOnlyWhatWasAppended(t *testing.T) {
	d := t.TempDir()
	a := jsWrite(t, d, "a.jsonl", 0, "a")
	r := jsReg([]adapters.Adapter{&fkAdapter{id: "inc", label: "inc", dir: d}}, Options{})
	jsScan(r, nil)
	if ids := jsScan(r, nil); len(ids) != 0 {
		t.Fatalf("an unchanged file produced %v", ids)
	}
	jsAppend(t, a, "a2")
	if ids := jsScan(r, nil); fmt.Sprint(ids) != "[a2]" {
		t.Fatalf("after the append: %v", ids)
	}
}

func TestDiscoveryGetsTheCapsAndTheCapHolds(t *testing.T) {
	d := t.TempDir()
	for i := 0; i < 20; i++ {
		jsWrite(t, d, fmt.Sprintf("f%02d.jsonl", i), 0, fmt.Sprintf("s%d", i))
	}
	ad := &fkAdapter{id: "caps", label: "caps", dir: d}
	r := jsReg([]adapters.Adapter{ad}, Options{MaxDepth: 3, MaxFiles: 7})
	ids := jsScan(r, nil)
	if ad.opts[0].MaxDepth != 3 || ad.opts[0].MaxFiles != 7 {
		t.Fatalf("discover options: %+v", ad.opts[0])
	}
	if ad.opts[0].SinceMs != 30*jsDay {
		t.Fatalf("default window passed to discover: %v", ad.opts[0].SinceMs)
	}
	if len(ids) != 7 {
		t.Fatalf("a discover result longer than MaxFiles gave %d files", len(ids))
	}
	// Defaults.
	ad2 := &fkAdapter{id: "d", label: "d", dir: d}
	jsScan(jsReg([]adapters.Adapter{ad2}, Options{}), nil)
	if o := ad2.opts[0]; o.MaxDepth != 8 || o.MaxFiles != 20000 {
		t.Fatalf("default caps: %+v", o)
	}
}

func TestRootsAreDedupedSortedAndSurviveAPanic(t *testing.T) {
	a := &fkAdapter{id: "a", label: "a", roots: func() []string { return []string{"/r/b", "/r/a"} }}
	b := &fkAdapter{id: "b", label: "b", roots: func() []string { return []string{"/r/a", "/r/c"} }}
	c := &fkAdapter{id: "c", label: "c", roots: func() []string { panic("x") }}
	r := jsReg([]adapters.Adapter{a, b, c}, Options{})
	if got := fmt.Sprint(r.Roots()); got != "[/r/a /r/b /r/c]" {
		t.Fatalf("roots = %s", got)
	}
}

func TestLiveHintsAggregateAndNeverThrow(t *testing.T) {
	d := t.TempDir()
	jsWrite(t, d, "a.jsonl", 0, "s1")
	now := jsNow
	hints := []adapters.LiveHint{{SessionID: "s1", Pid: os.Getpid(), RegistryStatus: "busy", UpdatedAt: jsNow}, {SessionID: "", Pid: 5}}
	ad := &fkAdapter{id: "lh", label: "lh", dir: d, liveHints: func() []adapters.LiveHint { return hints }}
	boom := &fkAdapter{id: "lh2", label: "lh2", dir: d, liveHints: func() []adapters.LiveHint { panic("x") }}
	absent := &fkAdapter{id: "lh3", label: "lh3", dir: d, detect: func() adapters.Detect { return adapters.Detect{State: "absent"} },
		liveHints: func() []adapters.LiveHint { return []adapters.LiveHint{{SessionID: "never", Pid: 1}} }}
	r := jsReg([]adapters.Adapter{boom, ad, absent}, Options{Now: func() float64 { return now }})
	jsScan(r, nil)
	got := r.LiveHints()
	if len(got) != 1 || got[0].SessionID != "s1" || got[0].Pid != os.Getpid() || got[0].RegistryStatus != "busy" {
		t.Fatalf("hints = %+v", got)
	}
	// The answer is cached for a second.
	hints = nil
	now += 500
	if len(r.LiveHints()) != 1 {
		t.Error("hints were not served from the cache")
	}
	now += 600
	if len(r.LiveHints()) != 0 {
		t.Error("hints were not refreshed after the cache expired")
	}
}

func TestPendingStartsAreFilteredAndStamped(t *testing.T) {
	ad := &fkAdapter{id: "omp", label: "omp", dir: t.TempDir(), pending: func() []adapters.PendingStart {
		return []adapters.PendingStart{
			{Pid: 10, StartedAt: 5, Cwd: "/w"}, {Pid: 0, StartedAt: 5}, {Pid: 11, StartedAt: math.NaN()}, {Pid: 12, StartedAt: math.Inf(1)},
		}
	}}
	boom := &fkAdapter{id: "x", label: "x", dir: t.TempDir(), pending: func() []adapters.PendingStart { panic("x") }}
	r := jsReg([]adapters.Adapter{boom, ad}, Options{})
	jsScan(r, nil)
	got := r.PendingStarts()
	if len(got) != 1 || got[0].Pid != 10 || got[0].Harness != "omp" || got[0].Cwd != "/w" {
		t.Fatalf("pending = %+v", got)
	}
}

func TestDeniedPathSkipsTheFileInsteadOfFailingTheAdapter(t *testing.T) {
	d := t.TempDir()
	jsWrite(t, d, "a.jsonl", 0, "a")
	denied := func(string) error { return safe.ErrDenied }
	tl := tailer.New(tailer.Options{Guard: denied})
	r := jsReg([]adapters.Adapter{&fkAdapter{id: "deny", label: "deny", dir: d}}, Options{Tailer: tl})
	if ids := jsScan(r, nil); len(ids) != 0 {
		t.Fatalf("a denied file was parsed: %v", ids)
	}
	if s := r.Health()[0]["state"]; s != "ok" && s != "degraded" && s != "unknown-format" {
		t.Fatalf("state %v", s)
	}
}

func TestHintedScanDoesNotCompleteTheInitialScan(t *testing.T) {
	d := t.TempDir()
	a := jsWrite(t, d, "a.jsonl", 0, "a")
	jsWrite(t, d, "b.jsonl", 0, "b")
	r := jsReg([]adapters.Adapter{&fkAdapter{id: "h", label: "h", dir: d}}, Options{})
	jsScan(r, []string{a})
	if r.Progress() != 0 {
		t.Fatalf("a hinted scan completed the initial scan (progress %v)", r.Progress())
	}
	jsScan(r, nil)
	if r.Progress() != 1 {
		t.Fatalf("progress %v after the full scan", r.Progress())
	}
}

func TestAPanickingParseDegradesAndRecoversWithoutLosingTheOtherFile(t *testing.T) {
	d := t.TempDir()
	jsWrite(t, d, "a.jsonl", 0, "a")
	now := jsNow
	ad := &fkAdapter{id: "pp", label: "pp", dir: d, parsePanic: true}
	r := jsReg([]adapters.Adapter{ad}, Options{BackoffMs: 1000, Now: func() float64 { return now }})
	jsScan(r, nil)
	if h := r.Health()[0]; h["state"] != "degraded" {
		t.Fatalf("%v", h)
	}
	ad.parsePanic = false
	now += 1500
	ids := jsScan(r, nil)
	if !jsHas(ids, "a") || r.Health()[0]["state"] != "ok" {
		t.Fatalf("after recovery: ids=%v health=%v", ids, r.Health()[0])
	}
}
