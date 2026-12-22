// Package testhealth is the in-memory project test/build health derived from tool events
// (src/core/test-health.js: classifyTestTool, createTestHealth).
//
// Invariants (same as the JS reference):
//   - Never panics on malformed events, clips strings, bounds seen/pending/project/run maps.
//   - ClassifyTestTool recognises common test/build command shapes in a tool summary (or name).
//   - Observe dedupes by ev.Key, starts pending runs only for classified calls carrying a callId, and records a
//     run only when a matching tool_result completes a pending call within 2 hours. Pending older than 2h is
//     dropped. tool_error marks a pending call failed (one run, never a double count).
//   - redSince is the start of the first failing run after a green/empty state; a later passing run resolves it
//     and accumulates the interval into redMs. Snapshot adds the current red interval up to `at` (>= 0).
//     Unknown outcomes (no boolean ok) count in `unknown` only.
//   - Snapshots contain only project names, clipped commands, harness names and numbers.
package testhealth

import (
	"math"
	"slices"
	"sort"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

const (
	projectMax       = 120
	harnessMax       = 60
	keyMax           = 240
	pendingTTLMs     = 2 * 60 * 60 * 1000
	maxSeen          = 20000
	redLogMax        = 2000
	callPartMax      = 200
	defaultProjects  = 80
	defaultRuns      = 100
	defaultPending   = 1000
	callKeySeparator = "\u0000"
)

func fin(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

func cleanText(v string, max int) string { return jsx.Head(jsTrim(v), max) }

func capOpt(v *float64, dflt int) int {
	if v == nil || !fin(*v) {
		return dflt
	}
	if n := math.Floor(*v); n >= 0 {
		return int(math.Min(n, math.MaxInt32))
	}
	return dflt
}

// ordered is a small insertion-ordered map (JS Map semantics needed for oldest-first eviction).
type ordered[V any] struct {
	m    map[string]V
	keys []string
}

func newOrdered[V any]() *ordered[V] { return &ordered[V]{m: map[string]V{}} }

func (o *ordered[V]) del(k string) {
	if _, ok := o.m[k]; !ok {
		return
	}
	delete(o.m, k)
	for i, x := range o.keys {
		if x == k {
			o.keys = append(o.keys[:i], o.keys[i+1:]...)
			break
		}
	}
}

// setBounded re-inserts k at the newest end and evicts the oldest beyond limit.
func (o *ordered[V]) setBounded(k string, v V, limit int) {
	if limit <= 0 {
		return
	}
	o.del(k)
	o.m[k] = v
	o.keys = append(o.keys, k)
	for len(o.keys) > limit {
		delete(o.m, o.keys[0])
		o.keys = o.keys[1:]
	}
}

// seenSet is a FIFO-bounded set of event keys.
type seenSet struct {
	m    map[string]struct{}
	ring []string
	head int
}

func (s *seenSet) remember(key string) bool {
	if key == "" {
		return true
	}
	if _, ok := s.m[key]; ok {
		return false
	}
	if len(s.ring) < maxSeen {
		s.ring = append(s.ring, key)
	} else {
		delete(s.m, s.ring[s.head])
		s.ring[s.head] = key
		s.head = (s.head + 1) % maxSeen
	}
	s.m[key] = struct{}{}
	return true
}

type pendingRun struct {
	sid, kind, command, project, harness string
	startTs                              float64
	failedByError                        bool
}

type knownRun struct {
	sid        string
	ts         float64
	kind       string
	command    string
	ok         bool
	durationMs float64
	harness    string // "" = null
}

type redEntry struct {
	sid string
	ts  float64
	seq int
	ok  bool
}

type projectState struct {
	project             string
	pass, fail, unknown int
	lastTest, lastBuild *knownRun
	timeline            []knownRun
	redSince            float64 // NaN = null
	redAccumMs, redBase float64
	redLog              []redEntry
	redSeq              int
	latestTs            float64 // NaN = null
	bySid               map[string]*counts
}

// counts are the runs of one session in a project.
type counts struct{ pass, fail, unknown int }

// Meta is the session context of an observed event (app.js: {project, harness}). "" = unknown.
type Meta struct {
	Project string
	Harness string
}

// Options configures New. Nil caps use the JS defaults (80 projects, 100 runs per project, 1000 pending).
type Options struct {
	Now               func() float64
	MaxProjects       *float64
	MaxRunsPerProject *float64
	MaxPending        *float64
}

// Health tracks test/build runs per project. Not safe for concurrent use.
type Health struct {
	now                          func() float64
	capProjects, capRuns, capPen int
	projects                     map[string]*projectState
	projectOrder                 []string
	pending                      *ordered[*pendingRun]
	seen                         seenSet
}

// New is createTestHealth.
func New(o Options) *Health {
	now := o.Now
	if now == nil {
		now = jsx.NowMs
	}
	return &Health{now: now, capProjects: capOpt(o.MaxProjects, defaultProjects), capRuns: capOpt(o.MaxRunsPerProject, defaultRuns),
		capPen: capOpt(o.MaxPending, defaultPending), projects: map[string]*projectState{}, pending: newOrdered[*pendingRun](),
		seen: seenSet{m: map[string]struct{}{}}}
}

func (h *Health) safeNow() (t float64) {
	defer func() {
		if recover() != nil {
			t = math.NaN()
		}
	}()
	return h.now()
}

func (h *Health) nowOr0() float64 {
	if t := h.safeNow(); fin(t) {
		return t
	}
	return 0
}

func sidOf(ev *event.Event) string { return jsx.Head(ev.SessionID, callPartMax) }

func callKeyOf(ev *event.Event) string {
	if ev.CallID == "" {
		return ""
	}
	return sidOf(ev) + callKeySeparator + jsx.Head(ev.CallID, callPartMax)
}

func (h *Health) prunePending(at float64) {
	if !fin(at) {
		return
	}
	for _, k := range append([]string(nil), h.pending.keys...) {
		if at-h.pending.m[k].startTs > pendingTTLMs {
			h.pending.del(k)
		}
	}
}

func (h *Health) ensureProject(name string) *projectState {
	if ps := h.projects[name]; ps != nil {
		return ps
	}
	if h.capProjects <= 0 {
		return nil
	}
	if len(h.projects) >= h.capProjects {
		victim := -1
		victimTs := math.Inf(1)
		for i, k := range h.projectOrder {
			ts := h.projects[k].latestTs
			if math.IsNaN(ts) {
				ts = math.Inf(-1)
			}
			if ts < victimTs {
				victim, victimTs = i, ts
			}
		}
		if victim >= 0 {
			delete(h.projects, h.projectOrder[victim])
			h.projectOrder = append(h.projectOrder[:victim], h.projectOrder[victim+1:]...)
		}
	}
	ps := &projectState{project: name, redSince: math.NaN(), latestTs: math.NaN(), bySid: map[string]*counts{}}
	h.projects[name] = ps
	h.projectOrder = append(h.projectOrder, name)
	return ps
}

// recomputeRed recomputes red intervals in start-time order (results may arrive out of order).
func recomputeRed(ps *projectState) {
	if len(ps.redLog) > 1 {
		sort.SliceStable(ps.redLog, func(i, j int) bool {
			a, b := ps.redLog[i], ps.redLog[j]
			if a.ts != b.ts {
				return a.ts < b.ts
			}
			return a.seq < b.seq
		})
	}
	if len(ps.redLog) > redLogMax {
		excess := len(ps.redLog) - redLogMax
		open := math.NaN()
		closed := ps.redBase
		openIdx := -1
		for i := 0; i < excess; i++ {
			r := ps.redLog[i]
			if !r.ok {
				if math.IsNaN(open) {
					open, openIdx = r.ts, i
				}
			} else if !math.IsNaN(open) {
				closed += math.Max(0, r.ts-open)
				open, openIdx = math.NaN(), -1
			}
		}
		ps.redBase = closed
		drop := excess
		if openIdx >= 0 {
			drop = openIdx
		}
		if drop > 0 {
			ps.redLog = append([]redEntry(nil), ps.redLog[drop:]...)
		}
	}
	open := math.NaN()
	closed := ps.redBase
	for _, r := range ps.redLog {
		if !r.ok {
			if math.IsNaN(open) {
				open = r.ts
			}
		} else if !math.IsNaN(open) {
			closed += math.Max(0, r.ts-open)
			open = math.NaN()
		}
	}
	ps.redSince = open
	ps.redAccumMs = closed
}

func (h *Health) recordRun(sid, project string, ts float64, kind, command string, ok *bool, durationMs float64, harness string) {
	ps := h.ensureProject(project)
	if ps == nil {
		return
	}
	if math.IsNaN(ps.latestTs) || ts > ps.latestTs {
		ps.latestTs = ts
	}
	own := ps.bySid[sid]
	if own == nil {
		own = &counts{}
		ps.bySid[sid] = own
	}
	if ok == nil {
		ps.unknown++
		own.unknown++
		return
	}
	known := knownRun{sid: sid, ts: ts, kind: kind, command: command, ok: *ok, durationMs: durationMs, harness: harness}
	if *ok {
		ps.pass++
		own.pass++
	} else {
		ps.fail++
		own.fail++
	}
	// Red state follows completed runs ordered by start time, not result arrival order.
	ps.redSeq++
	ps.redLog = append(ps.redLog, redEntry{sid, ts, ps.redSeq, *ok})
	recomputeRed(ps)
	switch kind {
	case "test":
		if ps.lastTest == nil || ts >= ps.lastTest.ts {
			k := known
			ps.lastTest = &k
		}
	case "build":
		if ps.lastBuild == nil || ts >= ps.lastBuild.ts {
			k := known
			ps.lastBuild = &k
		}
	}
	if h.capRuns > 0 {
		ps.timeline = append(ps.timeline, known)
		if len(ps.timeline) > h.capRuns {
			// Drop the oldest run by its start: the first scan reads the newest files first.
			oldest := 0
			for i, r := range ps.timeline {
				if r.ts < ps.timeline[oldest].ts {
					oldest = i
				}
			}
			ps.timeline = append(ps.timeline[:oldest], ps.timeline[oldest+1:]...)
		}
	}
}

// Observe feeds one tool/tool_result/tool_error event with its session meta. Never panics.
func (h *Health) Observe(ev *event.Event, meta Meta) {
	defer func() { _ = recover() }()
	if ev == nil {
		return
	}
	if ev.Type != "tool" && ev.Type != "tool_result" && ev.Type != "tool_error" {
		return
	}
	// Only events that start, fail or finish a recognised run are remembered: other tool calls would push the keys of
	// the runs out of the bounded set, and a transcript that is read again would count them twice.
	first := func() bool { return h.seen.remember(jsx.Head(ev.Key, keyMax)) }
	ts := ev.Ts
	if fin(ts) {
		h.prunePending(ts)
	}
	project := cleanText(meta.Project, projectMax)
	harness := cleanText(meta.Harness, harnessMax)
	if harness == "" {
		harness = cleanText(ev.Harness, harnessMax)
	}

	switch ev.Type {
	case "tool":
		cls := ClassifyTestTool(ev.Tool)
		if cls == nil {
			return
		}
		ck := callKeyOf(ev)
		if ck == "" || h.capPen <= 0 || !first() {
			return
		}
		start := ts
		if !fin(start) {
			start = h.nowOr0()
		}
		h.pending.setBounded(ck, &pendingRun{sid: sidOf(ev), kind: cls.Kind, command: cls.Command, startTs: start, project: project, harness: harness}, h.capPen)
	case "tool_error":
		ck := callKeyOf(ev)
		if ck == "" {
			return
		}
		p := h.pending.m[ck]
		if p == nil || !first() {
			return
		}
		if fin(ts) && ts-p.startTs > pendingTTLMs {
			h.pending.del(ck)
			return
		}
		p.failedByError = true
	default:
		// tool_result: a matching pending classified call completes one run (once).
		ck := callKeyOf(ev)
		if ck == "" {
			return
		}
		p := h.pending.m[ck]
		if p == nil || !first() {
			return
		}
		h.pending.del(ck)
		end := ts
		if !fin(end) {
			end = p.startTs
		}
		if end-p.startTs > pendingTTLMs {
			return
		}
		if project == "" {
			project = p.project
		}
		if project == "" {
			return
		}
		if harness == "" {
			harness = p.harness
		}
		ok := ev.OK
		if p.failedByError {
			f := false
			ok = &f
		}
		h.recordRun(p.sid, project, p.startTs, p.kind, p.command, ok, math.Max(0, end-p.startTs), harness)
	}
}

func nullable(v float64) any {
	if fin(v) {
		return v
	}
	return nil
}

func nstr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func (k *knownRun) view() any {
	if k == nil {
		return nil
	}
	return map[string]any{"ts": k.ts, "kind": k.kind, "command": k.command, "ok": k.ok, "durationMs": k.durationMs, "harness": nstr(k.harness)}
}

func emptyTotals() map[string]any {
	return map[string]any{"runs": 0, "pass": 0, "fail": 0, "projects": 0}
}

// Snapshot is the API view {generatedAt, projects: [...], totals: {runs, pass, fail, projects}}.
// A non-finite at falls back to now(). (app.js: testHealth.snapshot(Date.now()))
func (h *Health) Snapshot(at float64) (res map[string]any) {
	t := at
	if !fin(t) {
		t = h.nowOr0()
	}
	defer func() {
		if recover() != nil {
			res = map[string]any{"generatedAt": t, "projects": []any{}, "totals": emptyTotals()}
		}
	}()
	h.prunePending(t)
	type entry struct {
		latest float64
		name   string
		row    map[string]any
	}
	entries := []entry{}
	pass, fail, unknown := 0, 0, 0
	for _, name := range h.projectOrder {
		ps := h.projects[name]
		cur := 0.0
		if !math.IsNaN(ps.redSince) {
			cur = math.Max(0, t-ps.redSince)
		}
		redMs := math.Max(0, ps.redAccumMs+cur)
		tl := append([]knownRun(nil), ps.timeline...)
		sort.SliceStable(tl, func(i, j int) bool { return tl[i].ts < tl[j].ts })
		timeline := make([]any, 0, len(tl))
		for _, r := range tl {
			timeline = append(timeline, map[string]any{"ts": r.ts, "kind": r.kind, "ok": r.ok, "command": r.command, "durationMs": r.durationMs})
		}
		entries = append(entries, entry{ps.latestTs, ps.project, map[string]any{
			"project": ps.project, "lastTest": ps.lastTest.view(), "lastBuild": ps.lastBuild.view(),
			"pass": ps.pass, "fail": ps.fail, "unknown": ps.unknown, "redSince": nullable(ps.redSince), "redMs": redMs, "timeline": timeline,
		}})
		pass += ps.pass
		fail += ps.fail
		unknown += ps.unknown
	}
	sort.SliceStable(entries, func(i, j int) bool {
		x, y := entries[i].latest, entries[j].latest
		xn, yn := math.IsNaN(x), math.IsNaN(y)
		if xn != yn {
			return yn
		}
		if !xn && x != y {
			return x > y
		}
		return entries[i].name < entries[j].name
	})
	rows := []any{}
	for i, e := range entries {
		if i >= h.capProjects {
			break
		}
		rows = append(rows, e.row)
	}
	return map[string]any{
		"generatedAt": t,
		"projects":    rows,
		"totals":      map[string]any{"runs": pass + fail + unknown, "pass": pass, "fail": fail, "projects": len(rows)},
	}
}

// ForgetSession drops the runs of one session, and the projects only that session has tested (late hidden-project
// discovery). The runs of other sessions stay.
func (h *Health) ForgetSession(sid string) {
	defer func() { _ = recover() }()
	sid = jsx.Head(sid, callPartMax)
	for _, k := range slices.Clone(h.pending.keys) {
		if h.pending.m[k].sid == sid {
			h.pending.del(k)
		}
	}
	h.projectOrder = slices.DeleteFunc(h.projectOrder, func(name string) bool {
		ps := h.projects[name]
		own := ps.bySid[sid]
		if own == nil {
			return false
		}
		delete(ps.bySid, sid)
		if len(ps.bySid) == 0 {
			delete(h.projects, name)
			return true
		}
		ps.pass -= own.pass
		ps.fail -= own.fail
		ps.unknown -= own.unknown
		ps.timeline = slices.DeleteFunc(ps.timeline, func(r knownRun) bool { return r.sid == sid })
		ps.redLog = slices.DeleteFunc(ps.redLog, func(r redEntry) bool { return r.sid == sid })
		recomputeRed(ps)
		for _, last := range []**knownRun{&ps.lastTest, &ps.lastBuild} {
			if *last == nil || (*last).sid != sid {
				continue
			}
			kind := (*last).kind
			*last = nil
			for _, r := range ps.timeline {
				if r.kind == kind && (*last == nil || r.ts >= (*last).ts) {
					*last = &r
				}
			}
		}
		return false
	})
}
