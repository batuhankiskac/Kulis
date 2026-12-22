// Package waiting tracks sessions waiting for user attention (input / permission / stalled)
// (src/core/waiting.js: createWaitTracker).
//
// Invariants (same as the JS reference):
//   - Never panics on malformed session entries; missing strings become null, lengths are capped. Only
//     attention kinds input, permission and stalled count (tool-quiet and none do not).
//   - waitedMs = max(0, at - since); since falls back to lastActivityAt and entries without a finite since are
//     skipped.
//   - Episodes are keyed id|kind|since; an episode that disappears (attention cleared, session gone, kind/since
//     changed) resolves once with resolvedAt = at. The resolved list keeps the last maxResolved entries.
//   - Snapshot observes first, then aggregates the queue and today's (local day of at) resolutions.
package waiting

import (
	"fmt"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"kulis/internal/jsx"
	"kulis/internal/store"
)

const (
	defaultMaxResolved = 300
	defaultMaxRecent   = 25
	maxJSDateMs        = 8.64e15
)

var attentionKinds = map[string]bool{"input": true, "permission": true, "stalled": true}

func fin(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

func capStr(v string, max int) string {
	return jsx.Head(strings.TrimFunc(v, func(r rune) bool { return unicode.IsSpace(r) || r == '\uFEFF' }), max)
}

func nstr(s string) any {
	if s == "" {
		return nil
	}
	return s
}

func dayKey(t float64) string {
	if !fin(t) || math.Abs(t) > maxJSDateMs {
		return "Invalid"
	}
	d := time.UnixMilli(int64(math.Floor(t))).In(time.Local)
	return fmt.Sprintf("%d-%02d-%02d", d.Year(), int(d.Month()), d.Day())
}

type row struct {
	id, harness, kind                   string
	since, waitedMs                     float64
	status, tool, title, project, model string
}

func (r *row) view() map[string]any {
	return map[string]any{"id": r.id, "harness": nstr(r.harness), "kind": r.kind, "since": r.since, "waitedMs": r.waitedMs,
		"status": nstr(r.status), "tool": nstr(r.tool), "title": nstr(r.title), "project": nstr(r.project), "model": nstr(r.model)}
}

func normalizeSession(s *store.Session, at float64) *row {
	if s == nil || s.Attention == nil {
		return nil
	}
	id := capStr(s.ID, 200)
	if id == "" {
		return nil
	}
	att := s.Attention
	if !attentionKinds[att.Kind] {
		return nil
	}
	since := att.Since
	if !fin(since) {
		since = s.LastActivityAt
	}
	if !fin(since) {
		return nil
	}
	return &row{id: id, harness: capStr(s.Harness, 80), kind: att.Kind, since: since, waitedMs: math.Max(0, at-since),
		status: capStr(s.Status, 40), tool: capStr(att.Tool, 160), title: capStr(s.Title, 160), project: capStr(s.Project, 160),
		model: capStr(s.Model, 160)}
}

type episode struct {
	id, harness, kind string
	since             float64
}

type resolvedEp struct {
	id, harness, kind string
	since, resolvedAt float64
	waitedMs          float64
}

func (r resolvedEp) view() map[string]any {
	return map[string]any{"id": r.id, "harness": nstr(r.harness), "kind": r.kind, "since": r.since, "resolvedAt": r.resolvedAt, "waitedMs": r.waitedMs}
}

// Options configures New. MaxResolved/MaxRecent nil = 300/25 (0 is valid and disables the list).
type Options struct {
	Now         func() float64
	MaxResolved *float64
	MaxRecent   *float64
}

// Tracker is the wait tracker. Not safe for concurrent use.
type Tracker struct {
	now                    func() float64
	capResolved, capRecent int
	active                 map[string]episode
	activeOrder            []string
	resolved               []resolvedEp
}

func capOpt(v *float64, dflt int) int {
	if v == nil || !fin(*v) {
		return dflt
	}
	return int(math.Max(0, math.Min(math.Floor(*v), math.MaxInt32)))
}

// New is createWaitTracker.
func New(o Options) *Tracker {
	now := o.Now
	if now == nil {
		now = jsx.NowMs
	}
	return &Tracker{now: now, capResolved: capOpt(o.MaxResolved, defaultMaxResolved), capRecent: capOpt(o.MaxRecent, defaultMaxRecent),
		active: map[string]episode{}}
}

func (w *Tracker) safeNow() (t float64) {
	defer func() {
		if recover() != nil {
			t = math.NaN()
		}
	}()
	return w.now()
}

func (w *Tracker) resolveEntry(ep episode, t float64) {
	if w.capResolved == 0 {
		return
	}
	w.resolved = append(w.resolved, resolvedEp{ep.id, ep.harness, ep.kind, ep.since, t, math.Max(0, t-ep.since)})
	if n := len(w.resolved); n > w.capResolved {
		w.resolved = append([]resolvedEp(nil), w.resolved[n-w.capResolved:]...)
	}
}

// Forget drops every episode of one session, e.g. when a hidden project is learned late.
func (w *Tracker) Forget(id string) {
	id = capStr(id, 200)
	w.activeOrder = slices.DeleteFunc(w.activeOrder, func(k string) bool {
		if w.active[k].id != id {
			return false
		}
		delete(w.active, k)
		return true
	})
	w.resolved = slices.DeleteFunc(w.resolved, func(r resolvedEp) bool { return r.id == id })
}

func epKey(r *row) string {
	return r.id + "|" + r.kind + "|" + strconv.FormatFloat(r.since, 'g', -1, 64)
}

func (w *Tracker) observe(sessions []*store.Session, at float64) (out []*row) {
	defer func() {
		if recover() != nil {
			out = nil
		}
	}()
	t := at
	if !fin(t) {
		t = w.safeNow()
	}
	if !fin(t) {
		return nil
	}
	rows := []*row{}
	for _, s := range sessions {
		if r := normalizeSession(s, t); r != nil {
			rows = append(rows, r)
		}
	}
	sort.SliceStable(rows, func(i, j int) bool {
		if rows[i].waitedMs != rows[j].waitedMs {
			return rows[i].waitedMs > rows[j].waitedMs
		}
		return rows[i].id < rows[j].id
	})
	current := map[string]*row{}
	order := []string{}
	for _, r := range rows {
		k := epKey(r)
		if _, ok := current[k]; !ok {
			order = append(order, k)
		}
		current[k] = r
	}
	for _, k := range w.activeOrder {
		if _, ok := current[k]; !ok {
			w.resolveEntry(w.active[k], t)
		}
	}
	w.active = make(map[string]episode, len(order))
	w.activeOrder = order
	for _, k := range order {
		r := current[k]
		w.active[k] = episode{r.id, r.harness, r.kind, r.since}
	}
	return rows
}

// Observe diffs the current sessions against the tracked episodes and returns the queue rows
// ({id, harness, kind, since, waitedMs, status, tool, title, project, model}). A non-finite at uses now().
func (w *Tracker) Observe(sessions []*store.Session, at float64) []any {
	rows := w.observe(sessions, at)
	out := make([]any, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.view())
	}
	return out
}

func median(xs []float64) float64 {
	if len(xs) == 0 {
		return 0
	}
	s := append([]float64(nil), xs...)
	sort.Float64s(s)
	m := len(s) >> 1
	if len(s)%2 == 1 {
		return s[m]
	}
	return (s[m-1] + s[m]) / 2
}

// Snapshot is the waiting-room view {now, queue, totals, byHarness, recent}. It observes first.
// (app.js: waitTracker.snapshot(store.list(), clock()))
func (w *Tracker) Snapshot(sessions []*store.Session, at float64) map[string]any {
	queue := w.observe(sessions, at)
	t := at
	if !fin(t) {
		t = w.safeNow()
	}
	if !fin(t) {
		t = 0
	}
	today := dayKey(t)
	todayResolved := []resolvedEp{}
	for _, r := range w.resolved {
		if dayKey(r.resolvedAt) == today {
			todayResolved = append(todayResolved, r)
		}
	}
	waits := make([]float64, 0, len(todayResolved))
	total, longestToday := 0.0, 0.0
	for _, r := range todayResolved {
		waits = append(waits, r.waitedMs)
		total += r.waitedMs
		longestToday = math.Max(longestToday, r.waitedMs)
	}
	longest := 0.0
	for _, r := range queue {
		if r.waitedMs > longest {
			longest = r.waitedMs
		}
	}
	type bucket struct {
		harness                       string
		waiting, resolvedToday        int
		longestMs, totalWaitedTodayMs float64
	}
	bm := map[string]*bucket{}
	order := []*bucket{}
	get := func(h string) *bucket {
		b := bm[h]
		if b == nil {
			b = &bucket{harness: h}
			bm[h] = b
			order = append(order, b)
		}
		return b
	}
	for _, r := range queue {
		b := get(r.harness)
		b.waiting++
		if r.waitedMs > b.longestMs {
			b.longestMs = r.waitedMs
		}
	}
	for _, r := range todayResolved {
		b := get(r.harness)
		b.resolvedToday++
		b.totalWaitedTodayMs += r.waitedMs
	}
	sort.SliceStable(order, func(i, j int) bool {
		a, b := order[i], order[j]
		if a.waiting != b.waiting {
			return a.waiting > b.waiting
		}
		if a.totalWaitedTodayMs != b.totalWaitedTodayMs {
			return a.totalWaitedTodayMs > b.totalWaitedTodayMs
		}
		return a.harness < b.harness
	})
	byHarness := make([]any, 0, len(order))
	for _, b := range order {
		byHarness = append(byHarness, map[string]any{"harness": nstr(b.harness), "waiting": b.waiting, "longestMs": b.longestMs,
			"resolvedToday": b.resolvedToday, "totalWaitedTodayMs": b.totalWaitedTodayMs})
	}
	qv := make([]any, 0, len(queue))
	for _, r := range queue {
		qv = append(qv, r.view())
	}
	recent := []any{}
	if w.capRecent > 0 {
		from := max(0, len(w.resolved)-w.capRecent)
		for _, r := range w.resolved[from:] {
			recent = append(recent, r.view())
		}
	}
	return map[string]any{
		"now":   t,
		"queue": qv,
		"totals": map[string]any{
			"waiting":            len(queue),
			"longestMs":          longest,
			"resolvedToday":      len(todayResolved),
			"totalWaitedTodayMs": total,
			"medianWaitTodayMs":  median(waits),
			"longestWaitTodayMs": longestToday,
		},
		"byHarness": byHarness,
		"recent":    recent,
	}
}
