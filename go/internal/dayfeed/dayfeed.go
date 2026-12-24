// Package dayfeed is the in-memory daily event feed behind the dashboard's Today view.
//
// Invariants:
//   - Pure/in-memory, never panics on malformed input.
//   - Tracks only the current local calendar day. Events outside the snapshot day are pruned; at most maxEvents
//     are retained and at most 200 newest-first returned by Snapshot. Timestamps are clamped to their local day.
//   - Observe seeds started/finished events for today on the first call (never floods older sessions), then
//     diffs by session id: new -> session_started, status change -> session_finished, and attention changes
//     between input/permission/stalled -> waiting_started/waiting_resolved (with waitMs). Strings are clipped;
//     raw prompts, tool args and paths are never stored.
//   - ObserveRecords baselines known record values on the first call and later emits record events on
//     improvements.
//   - Session tracking is bounded (maxSess) and stale ids are pruned; snapshots are fresh values.
package dayfeed

import (
	"fmt"
	"math"
	"sort"

	"kulis/internal/calendar"
	"kulis/internal/jsx"
	"kulis/internal/ordmap"
	"kulis/internal/store"
)

const (
	snapshotEventCap = 200
	maxRecordKeys    = 50
	staleSessionMs   = 2 * calendar.DayMs
	maxEvents        = 500
	// The feed must remember every session of the store: one it has forgotten counts as started now (R99-A3).
	maxSess        = 100_000
	statusFinished = "finished"
	statusActive   = "active"
	nightOwlHour   = "nightOwlHour"
)

var knownRecordNames = []string{"longestSession", "biggestCall", "mostSubagents", "mostTokensDay", "peakParallel", "bestCacheHit", nightOwlHour}

var recordFields = map[string][]string{
	"longestSession": {"durationMs"},
	"biggestCall":    {"tokens"},
	"mostSubagents":  {"count"},
	"mostTokensDay":  {"tokens"},
	"peakParallel":   {"count"},
	"bestCacheHit":   {"rate"},
	nightOwlHour:     {"value"},
}

var genericRecordFields = []string{"value", "durationMs", "tokens", "count", "rate", "minutes"}

type dayBounds struct {
	start, end float64
	label      string
}

// localDay returns the local day bounds of ts (start inclusive, end exclusive) and its YYYY-MM-DD label.
func localDay(ts float64) dayBounds {
	if !jsx.IsFinite(ts) || math.Abs(ts) > calendar.MaxMs {
		ts = jsx.NowMs()
	}
	start, end := calendar.Bounds(ts)
	day, _ := calendar.Day(ts)
	return dayBounds{start: start, end: end, label: calendar.Label(day)}
}

func clampToDay(ts float64, b dayBounds) float64 {
	if !jsx.IsFinite(ts) {
		return b.start
	}
	return math.Min(math.Max(ts, b.start), math.Max(b.start, b.end-1))
}

// feedEvent is one stored event; empty strings and nil numbers are absent keys in the view.
type feedEvent struct {
	id, typ                            string
	ts                                 float64
	sessionID, harness, project, model string
	title, waitKind, alertKind, level  string
	recordName                         string
	waitMs, value                      *float64
}

func (e *feedEvent) view() map[string]any {
	m := map[string]any{"id": e.id, "type": e.typ, "ts": e.ts}
	set := func(k, v string) {
		if v != "" {
			m[k] = v
		}
	}
	set("sessionId", e.sessionID)
	set("harness", e.harness)
	set("project", e.project)
	set("model", e.model)
	set("title", e.title)
	set("waitKind", e.waitKind)
	set("alertKind", e.alertKind)
	set("level", e.level)
	set("recordName", e.recordName)
	if e.waitMs != nil {
		m["waitMs"] = *e.waitMs
	}
	if e.value != nil {
		m["value"] = *e.value
	}
	return m
}

type wrapped struct {
	seq int
	ev  *feedEvent
}

type known struct {
	status   string
	attKind  string
	attSince float64 // NaN = null
	lastSeen float64
}

type sessCtx struct{ sid, harness, project, model, title string }

// Options configures New.
type Options struct {
	Now func() float64
}

// Feed is the day feed. Not safe for concurrent use.
type Feed struct {
	now                func() float64
	capEvents, capSess int
	events             []wrapped
	seq                int
	known              ordmap.Map[string, known] // by session id, the least recently seen first
	seeded             bool
	recordBase         map[string]float64
	recordsSeeded      bool
}

// New is createDayFeed.
func New(o Options) *Feed {
	now := o.Now
	if now == nil {
		now = jsx.NowMs
	}
	return &Feed{now: now, capEvents: maxEvents, capSess: maxSess, recordBase: map[string]float64{}}
}

func (f *Feed) resolveAt(at float64) float64 {
	if jsx.IsFinite(at) {
		return at
	}
	return jsx.NowOr(f.now)
}

func (f *Feed) push(ev *feedEvent) {
	f.seq++
	ev.id = fmt.Sprintf("e%d", f.seq)
	f.events = append(f.events, wrapped{f.seq, ev})
}

func (f *Feed) pushEvent(typ string, ts float64, ctx *sessCtx, waitKind string, waitMs *float64) {
	ev := &feedEvent{typ: typ, ts: jsx.Round(ts), waitKind: waitKind, waitMs: waitMs}
	if ctx != nil {
		ev.sessionID, ev.harness, ev.project, ev.model, ev.title = ctx.sid, ctx.harness, ctx.project, ctx.model, ctx.title
	}
	f.push(ev)
}

func (f *Feed) pruneDay(b dayBounds) {
	if len(f.events) == 0 {
		return
	}
	next := f.events[:0]
	for _, w := range f.events {
		if w.ev.ts >= b.start && w.ev.ts < b.end {
			next = append(next, w)
		}
	}
	for i := len(next); i < len(f.events); i++ {
		f.events[i] = wrapped{}
	}
	f.events = next
}

func (f *Feed) trimEvents() {
	if len(f.events) <= f.capEvents {
		return
	}
	sort.SliceStable(f.events, func(i, j int) bool {
		a, b := f.events[i], f.events[j]
		if a.ev.ts != b.ev.ts {
			return a.ev.ts < b.ev.ts
		}
		return a.seq < b.seq
	})
	f.events = append([]wrapped(nil), f.events[len(f.events)-f.capEvents:]...)
}

func (f *Feed) pruneKnown(t float64) {
	cutoff := t - staleSessionMs
	for sid, k := range f.known.All() {
		if k.lastSeen < cutoff {
			f.known.Delete(sid)
		}
	}
	f.known.Trim(f.capSess)
}

func (f *Feed) processSession(s *store.Session, t float64, b dayBounds, firstRun bool) {
	if s == nil {
		return
	}
	sid := jsx.TrimHead(s.ID, 200)
	if sid == "" {
		return
	}
	ctx := &sessCtx{sid: sid, harness: jsx.TrimHead(s.Harness, 40), project: jsx.TrimHead(s.Project, 120), model: jsx.TrimHead(s.Model, 120), title: jsx.TrimHead(s.Title, 120)}
	finished := s.Status == statusFinished
	status := statusActive
	if finished {
		status = statusFinished
	}
	startedAt, lastActivityAt := s.StartedAt, s.LastActivityAt
	or := func(v float64) float64 {
		if jsx.IsFinite(v) {
			return v
		}
		return t
	}
	startedTs := clampToDay(or(startedAt), b)
	activityTs := clampToDay(or(lastActivityAt), b)

	attKind := ""
	attSince := math.NaN()
	if !finished && s.Attention != nil && store.NeedsHuman(s.Attention.Kind) {
		attKind = s.Attention.Kind
		attSince = or(s.Attention.Since)
	}

	prev, had := f.known.Get(sid)
	f.known.Renew(sid, known{status, attKind, attSince, t})
	if firstRun {
		if jsx.IsFinite(startedAt) && startedAt >= b.start {
			f.pushEvent("session_started", startedTs, ctx, "", nil)
		}
		if finished && jsx.IsFinite(lastActivityAt) && lastActivityAt >= b.start {
			f.pushEvent("session_finished", activityTs, ctx, "", nil)
		}
		return
	}
	if !had {
		f.pushEvent("session_started", startedTs, ctx, "", nil)
		if finished {
			f.pushEvent("session_finished", activityTs, ctx, "", nil)
		}
		if attKind != "" {
			f.pushEvent("waiting_started", clampToDay(or(attSince), b), ctx, attKind, nil)
		}
		return
	}
	if prev.attKind != attKind {
		if prev.attKind != "" {
			since := or(prev.attSince)
			waitMs := math.Max(0, jsx.Round(t-since))
			f.pushEvent("waiting_resolved", clampToDay(t, b), ctx, prev.attKind, &waitMs)
		}
		if attKind != "" {
			f.pushEvent("waiting_started", clampToDay(or(attSince), b), ctx, attKind, nil)
		}
	}
	if prev.status != statusFinished && finished {
		f.pushEvent("session_finished", activityTs, ctx, "", nil)
	}
}

// Observe feeds the current live store sessions (nil = JS null: nothing is scanned and the feed is not seeded).
// The first call with a list seeds today's started/finished events without flooding older sessions.
// A non-finite at uses now(). (app.js: dayFeed.observe(store.list(), at))
func (f *Feed) Observe(sessions []*store.Session, at float64) {
	defer func() { _ = recover() }()
	t := f.resolveAt(at)
	b := localDay(t)
	f.pruneDay(b)
	if sessions != nil {
		firstRun := !f.seeded
		f.seeded = true
		scanCap := max(1000, f.capSess*2)
		for i, s := range sessions {
			if i >= scanCap {
				break
			}
			func() {
				defer func() { _ = recover() }() // skip malformed session
				f.processSession(s, t, b, firstRun)
			}()
		}
	}
	f.pruneDay(b)
	f.pruneKnown(t)
	f.trimEvents()
}

// Alert is an alert notice for the feed. At nil = now().
type Alert struct {
	Kind  string
	Level string
	At    *float64
}

// AddAlert adds an alert event (kind clipped to 40, default "alert"; level clipped to 20) and returns its view.
// (app.js: dayFeed.addAlert({kind, level, at}))
func (f *Feed) AddAlert(info Alert) (res map[string]any) {
	defer func() {
		if recover() != nil {
			res = nil
		}
	}()
	ts := jsx.NowOr(f.now)
	if info.At != nil && jsx.IsFinite(*info.At) {
		ts = *info.At
	}
	b := localDay(ts)
	kind := jsx.TrimHead(info.Kind, 40)
	if kind == "" {
		kind = "alert"
	}
	ev := &feedEvent{typ: "alert", ts: jsx.Round(clampToDay(ts, b)), alertKind: kind, level: jsx.TrimHead(info.Level, 20)}
	f.push(ev)
	f.trimEvents()
	return ev.view()
}

func toNum(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case float32:
		return float64(x), true
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case int32:
		return float64(x), true
	case uint:
		return float64(x), true
	case uint64:
		return float64(x), true
	case uint32:
		return float64(x), true
	}
	return 0, false
}

func recordValue(name string, raw any) (float64, bool) {
	if n, ok := toNum(raw); ok {
		return n, jsx.IsFinite(n) && n >= 0
	}
	obj, ok := raw.(map[string]any)
	if !ok || obj == nil {
		return 0, false
	}
	for _, fields := range [][]string{recordFields[name], genericRecordFields} {
		for _, k := range fields {
			if n, ok := toNum(obj[k]); ok && jsx.IsFinite(n) && n >= 0 {
				return n, true
			}
		}
	}
	return 0, false
}

// ObserveRecords baselines the stats records on the first call; later improvements (nightOwlHour: any change)
// emit record events. records nil = JS null (ignored, not a baseline). Unknown record names are handled after
// the known ones in sorted order (Go maps have no insertion order). (app.js: dayFeed.observeRecords(records, at))
func (f *Feed) ObserveRecords(records map[string]any, at float64) {
	defer func() { _ = recover() }()
	if records == nil {
		return
	}
	t := f.resolveAt(at)
	b := localDay(t)
	ts := clampToDay(t, b)
	firstRun := !f.recordsSeeded
	handled := 0
	handle := func(rawName string) {
		if handled >= maxRecordKeys {
			return
		}
		value, ok := recordValue(rawName, records[rawName])
		if !ok {
			return
		}
		name := jsx.TrimHead(rawName, 60)
		if name == "" {
			return
		}
		handled++
		prev, had := f.recordBase[name]
		if firstRun {
			f.recordBase[name] = value
			return
		}
		improved := !had
		if had {
			if name == nightOwlHour {
				improved = value != prev
			} else {
				improved = value > prev
			}
		}
		if improved {
			f.recordBase[name] = value
			v := value
			f.push(&feedEvent{typ: "record", ts: jsx.Round(ts), recordName: name, value: &v})
		}
	}
	isKnown := map[string]bool{}
	for _, name := range knownRecordNames {
		isKnown[name] = true
		if _, ok := records[name]; ok {
			handle(name)
		}
	}
	if handled < maxRecordKeys {
		others := []string{}
		for k := range records {
			if !isKnown[k] {
				others = append(others, k)
			}
		}
		sort.Strings(others)
		for _, k := range others {
			if handled >= maxRecordKeys {
				break
			}
			handle(k)
		}
	}
	f.recordsSeeded = true
	f.trimEvents()
}

// ForgetSession removes one session's feed state and events (late hidden-project discovery).
func (f *Feed) ForgetSession(sid string) {
	defer func() { _ = recover() }()
	if sid == "" {
		return
	}
	f.known.Delete(sid)
	kept := f.events[:0]
	for _, w := range f.events {
		if w.ev.sessionID != sid {
			kept = append(kept, w)
		}
	}
	for i := len(kept); i < len(f.events); i++ {
		f.events[i] = wrapped{}
	}
	f.events = kept
}

func emptySummary() map[string]any {
	return map[string]any{"started": 0, "finished": 0, "waitingStarted": 0, "waitingResolved": 0, "alerts": 0, "records": 0}
}

// Snapshot is the Today feed view {generatedAt, day, events (newest first, <= 200), summary}.
// A non-finite at uses now(). (app.js: dayFeed.snapshot(at); the app adds totals/top)
func (f *Feed) Snapshot(at float64) (res map[string]any) {
	defer func() {
		if recover() != nil {
			res = map[string]any{"generatedAt": jsx.NowMs(), "day": localDay(jsx.NowOr(f.now)).label, "events": []any{}, "summary": emptySummary()}
		}
	}()
	t := f.resolveAt(at)
	b := localDay(t)
	f.pruneDay(b)
	counts := map[string]int{}
	for _, w := range f.events {
		counts[w.ev.typ]++
	}
	sorted := append([]wrapped(nil), f.events...)
	sort.SliceStable(sorted, func(i, j int) bool {
		a, c := sorted[i], sorted[j]
		if a.ev.ts != c.ev.ts {
			return a.ev.ts > c.ev.ts
		}
		return a.seq > c.seq
	})
	out := []any{}
	for i := 0; i < len(sorted) && i < snapshotEventCap; i++ {
		out = append(out, sorted[i].ev.view())
	}
	return map[string]any{
		"generatedAt": jsx.Round(t),
		"day":         b.label,
		"events":      out,
		"summary": map[string]any{
			"started":         counts["session_started"],
			"finished":        counts["session_finished"],
			"waitingStarted":  counts["waiting_started"],
			"waitingResolved": counts["waiting_resolved"],
			"alerts":          counts["alert"],
			"records":         counts["record"],
		},
	}
}
