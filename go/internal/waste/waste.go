// Package waste is the in-memory failed / retry / stuck usage tracking behind the Waste report
//
// Invariants:
//   - Observe accepts one normalized usage observation and never panics. `Key` dedupes observations
//     (bounded map): a repeated key is ignored.
//   - failed = errorStatus != 0 || stopReason == "error"; failed calls are bucketed into one category
//     (perf.ClassifyError). Raw error text is only used for the category.
//   - retry = a call whose session's previous observed usage (by ts) failed and ts - prevTs <= retryWindowMs.
//   - stuck = a call observed while the session was stuck (the caller tells).
//   - Unpriced usage still adds calls/tokens but USD sums stay null when nothing in that bucket was priced.
//   - Windows use local calendar days: today, d7 = today + 6 previous days, d30 = today + 29; future-dated
//     observations are excluded. Entity rows cover d30, capped at 50 each. The newest maxRows observations count.
package waste

import (
	"math"
	"slices"
	"sort"

	"kulis/internal/calendar"
	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/ordmap"
	"kulis/internal/perf"
)

const (
	maxLabel      = 120
	maxSid        = 120
	maxKey        = 200
	maxEntityRows = 50
	maxRows       = 2500
	maxSessions   = 1000
	maxKeys       = maxRows * 4
	retryWindowMs = 10 * 60 * 1000
	unknownLabel  = "unknown"
)

func finNonNeg(p *float64) float64 {
	if p != nil && jsx.IsFinite(*p) && *p >= 0 {
		return *p
	}
	return math.NaN()
}

func label(v string) string {
	if v == "" {
		return unknownLabel
	}
	return jsx.Head(v, maxLabel)
}

// Obs is one usage observation (app.js waste.observe({...}) fields). Optional strings: "" = null.
type Obs struct {
	Key              string
	Sid              string
	Ts               float64
	Harness          string
	Model            string
	Provider         string
	Project          string
	Tokens           *event.Tokens
	ApiEquivalentUsd *float64
	BilledUsd        *float64
	Basis            string
	StopReason       string
	ErrorStatus      *int
	ErrorText        string
	Stuck            bool // the session was stuck when the call was made
}

type record struct {
	key                     string // "" = none
	ts                      float64
	sid                     string // "" = null
	harness, model, project string
	tokens                  float64
	api, billed             float64 // NaN = null
	failed                  bool
	kind                    string
	retry                   bool
	stuck                   bool
}

type sessState struct {
	lastTs     float64
	lastFailed bool
}

// Options configures New.
type Options struct {
	Now func() float64
}

// Tracker is the waste tracker. Not safe for concurrent use.
type Tracker struct {
	now                       func() float64
	rowsCap, sessCap, keysCap int
	retryMs                   float64
	records                   []record
	seen                      ordmap.Map[string, struct{}]
	held                      map[string]int                // key -> index in records (-1 = forgotten): never counted again, also when gone from seen
	sessions                  ordmap.Map[string, sessState] // least recently active first
}

// New is createWasteTracker.
func New(o Options) *Tracker {
	now := o.Now
	if now == nil {
		now = jsx.NowMs
	}
	return &Tracker{now: now, rowsCap: maxRows, sessCap: maxSessions, keysCap: maxKeys, retryMs: retryWindowMs, held: map[string]int{}}
}

// Observe records one usage observation. Never panics.
func (w *Tracker) Observe(info Obs) {
	defer func() { _ = recover() }()
	ts := info.Ts
	if !jsx.IsFinite(ts) {
		return
	}
	key := jsx.Head(info.Key, maxKey)
	if key != "" {
		if _, ok := w.held[key]; ok || w.seen.Has(key) {
			return
		}
		w.seen.Set(key, struct{}{})
		w.seen.Trim(w.keysCap)
		w.held[key] = len(w.records)
	}
	sid := jsx.Head(info.Sid, maxSid)
	tokens, api, billed := amounts(&info)
	failed, kind := outcome(&info)
	retry := false
	if sid != "" {
		st, known := w.sessions.Get(sid)
		retry = known && st.lastFailed && ts >= st.lastTs && ts-st.lastTs <= w.retryMs
		if !known || ts >= st.lastTs {
			st = sessState{ts, failed}
		}
		w.sessions.Renew(sid, st)
		w.sessions.Trim(w.sessCap)
	}

	w.records = append(w.records, record{key: key, ts: ts, sid: sid, harness: label(info.Harness), model: label(info.Model), project: label(info.Project),
		tokens: tokens, api: api, billed: billed, failed: failed, kind: kind, retry: retry, stuck: info.Stuck})
	if len(w.records) > w.rowsCap+w.rowsCap/4 {
		w.trimRecords()
	}
}

func amounts(info *Obs) (tokens, api, billed float64) {
	if t := info.Tokens; t != nil {
		for _, v := range []int64{t.In, t.Out, t.CacheRead, t.CacheWrite} {
			if v > 0 {
				tokens += float64(v)
			}
		}
	}
	api = math.NaN()
	if info.Basis != "unpriced" {
		api = finNonNeg(info.ApiEquivalentUsd)
	}
	return tokens, api, finNonNeg(info.BilledUsd)
}

// outcome tells whether the call failed, and how.
func outcome(info *Obs) (failed bool, kind string) {
	if (info.ErrorStatus != nil && *info.ErrorStatus != 0) || info.StopReason == "error" {
		return true, perf.ClassifyError("error", info.ErrorStatus, info.ErrorText).Kind
	}
	return false, ""
}

// Amend gives an already counted call its newer owner, labels, tokens, cost, time and outcome: a call is written again
// while its answer grows, and its model or price can arrive later. A start sees only the last version, so the report must
// not depend on the first one (R101-B1). Whether it was a retry stays as first observed. The stuck state changes only
// with the time: a call that is applied again for its price comes without one. False when the call is not in the list.
func (w *Tracker) Amend(info Obs) bool {
	i, ok := w.held[jsx.Head(info.Key, maxKey)]
	if !ok || i < 0 {
		return false
	}
	r := &w.records[i]
	r.sid = jsx.Head(info.Sid, maxSid)
	r.harness, r.model, r.project = label(info.Harness), label(info.Model), label(info.Project)
	r.tokens, r.api, r.billed = amounts(&info)
	r.failed, r.kind = outcome(&info)
	if jsx.IsFinite(info.Ts) && info.Ts != r.ts {
		r.ts, r.stuck = info.Ts, info.Stuck
	}
	// The next call of the session is a retry when this one failed after all.
	if s, ok := w.sessions.Get(r.sid); ok && r.ts >= s.lastTs {
		w.sessions.Set(r.sid, sessState{r.ts, r.failed})
	}
	return true
}

// trimRecords keeps the rowsCap newest calls by their time. The first scan reads the newest files first, so dropping
// the first observed ones would lose the calls of today to the old sessions that are read later. Observe lets the list
// grow by a quarter between two trims; Snapshot trims first, so the slack never shows.
func (w *Tracker) trimRecords() {
	n := len(w.records)
	if n <= w.rowsCap {
		return
	}
	order := make([]int, n)
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(i, j int) bool { return w.records[order[i]].ts < w.records[order[j]].ts })
	keep := order[n-w.rowsCap:]
	sort.Ints(keep) // observation order decides ties in the rows
	kept := make([]record, len(keep), w.rowsCap+w.rowsCap/4+1)
	clear(w.held)
	for i, k := range keep {
		kept[i] = w.records[k]
		if kept[i].key != "" {
			w.held[kept[i].key] = i
		}
	}
	w.records = kept
}

func usd(sum float64, priced int) any {
	if priced > 0 {
		return jsx.RoundTo(sum, 1e9)
	}
	return nil
}

func windowOf(list []*record) map[string]any {
	var failedCalls, failedPriced, failedUnpriced, failedBilledN, retryCalls, retryPriced, stuckCalls, stuckPriced int
	var failedTokens, failedApi, failedBilled, retryTokens, retryApi, stuckTokens, stuckApi float64
	type cat struct {
		kind        string
		calls       int
		tokens, api float64
		priced      int
	}
	cats := map[string]*cat{}
	catOrder := []string{}
	for _, r := range list {
		if r.failed {
			failedCalls++
			failedTokens += r.tokens
			if jsx.IsFinite(r.api) {
				failedPriced++
				failedApi += r.api
			} else {
				failedUnpriced++
			}
			if jsx.IsFinite(r.billed) {
				failedBilledN++
				failedBilled += r.billed
			}
			k := r.kind
			c := cats[k]
			if c == nil {
				c = &cat{kind: k}
				cats[k] = c
				catOrder = append(catOrder, k)
			}
			c.calls++
			c.tokens += r.tokens
			if jsx.IsFinite(r.api) {
				c.priced++
				c.api += r.api
			}
		}
		if r.retry {
			retryCalls++
			retryTokens += r.tokens
			if jsx.IsFinite(r.api) {
				retryPriced++
				retryApi += r.api
			}
		}
		if r.stuck {
			stuckCalls++
			stuckTokens += r.tokens
			if jsx.IsFinite(r.api) {
				stuckPriced++
				stuckApi += r.api
			}
		}
	}
	cl := make([]*cat, 0, len(catOrder))
	for _, k := range catOrder {
		cl = append(cl, cats[k])
	}
	sort.SliceStable(cl, func(i, j int) bool {
		a, b := cl[i], cl[j]
		if a.calls != b.calls {
			return a.calls > b.calls
		}
		if a.tokens != b.tokens {
			return a.tokens > b.tokens
		}
		return a.kind < b.kind
	})
	categories := make([]any, 0, len(cl))
	for _, c := range cl {
		categories = append(categories, map[string]any{"kind": c.kind, "calls": c.calls, "tokens": c.tokens, "apiUsd": usd(c.api, c.priced)})
	}
	return map[string]any{
		"failedCalls":     failedCalls,
		"failedTokens":    failedTokens,
		"failedApiUsd":    usd(failedApi, failedPriced),
		"failedBilledUsd": usd(failedBilled, failedBilledN),
		"failedPartial":   failedCalls > 0 && failedUnpriced > 0,
		"retryCalls":      retryCalls,
		"retryTokens":     retryTokens,
		"retryApiUsd":     usd(retryApi, retryPriced),
		"stuckCalls":      stuckCalls,
		"stuckTokens":     stuckTokens,
		"stuckApiUsd":     usd(stuckApi, stuckPriced),
		"categories":      categories,
	}
}

func entityRows(list []*record, field func(*record) string) []any {
	type agg struct {
		name                                                  string
		failedCalls, failedPriced, failedUnpriced, retryCalls int
		retryPriced, stuckCalls, stuckPriced, totalCalls      int
		failedTokens, failedApi, retryApi, stuckApi           float64
	}
	m := map[string]*agg{}
	order := []*agg{}
	for _, r := range list {
		name := field(r)
		a := m[name]
		if a == nil {
			a = &agg{name: name}
			m[name] = a
			order = append(order, a)
		}
		a.totalCalls++
		if r.failed {
			a.failedCalls++
			a.failedTokens += r.tokens
			if jsx.IsFinite(r.api) {
				a.failedPriced++
				a.failedApi += r.api
			} else {
				a.failedUnpriced++
			}
		}
		if r.retry {
			a.retryCalls++
			if jsx.IsFinite(r.api) {
				a.retryPriced++
				a.retryApi += r.api
			}
		}
		if r.stuck {
			a.stuckCalls++
			if jsx.IsFinite(r.api) {
				a.stuckPriced++
				a.stuckApi += r.api
			}
		}
	}
	sort.SliceStable(order, func(i, j int) bool {
		x, y := order[i], order[j]
		switch {
		case x.failedCalls != y.failedCalls:
			return x.failedCalls > y.failedCalls
		case x.failedTokens != y.failedTokens:
			return x.failedTokens > y.failedTokens
		case x.stuckCalls != y.stuckCalls:
			return x.stuckCalls > y.stuckCalls
		case x.totalCalls != y.totalCalls:
			return x.totalCalls > y.totalCalls
		}
		return x.name < y.name
	})
	out := []any{}
	for i, a := range order {
		if i >= maxEntityRows {
			break
		}
		out = append(out, map[string]any{
			"name": a.name, "failedCalls": a.failedCalls, "failedTokens": a.failedTokens,
			"failedApiUsd": usd(a.failedApi, a.failedPriced), "failedPartial": a.failedCalls > 0 && a.failedUnpriced > 0,
			"retryCalls": a.retryCalls, "retryApiUsd": usd(a.retryApi, a.retryPriced),
			"stuckCalls": a.stuckCalls, "stuckApiUsd": usd(a.stuckApi, a.stuckPriced), "totalCalls": a.totalCalls,
		})
	}
	return out
}

// Snapshot is the API view {generatedAt, windows: {today, d7, d30}, rows: {byHarness, byModel, byProject}}; the app
// adds `stuck`, the sessions that are stuck now. A non-finite at falls back to now().
func (w *Tracker) Snapshot(at float64) map[string]any {
	ref := at
	if !jsx.IsFinite(ref) {
		ref = jsx.SafeNow(w.now)
	}
	if !jsx.IsFinite(ref) {
		ref = jsx.NowMs()
	}
	w.trimRecords()
	r30, r7, rToday := []*record{}, []*record{}, []*record{}
	if today, ok := calendar.Day(ref); ok {
		for i := range w.records {
			r := &w.records[i]
			d, ok := calendar.Day(r.ts)
			if !ok {
				continue
			}
			if calendar.Month.Includes(d, today) {
				r30 = append(r30, r)
			}
			if calendar.Week.Includes(d, today) {
				r7 = append(r7, r)
			}
			if d == today {
				rToday = append(rToday, r)
			}
		}
	}
	return map[string]any{
		"generatedAt": ref,
		"windows":     map[string]any{"today": windowOf(rToday), "d7": windowOf(r7), "d30": windowOf(r30)},
		"rows": map[string]any{
			"byHarness": entityRows(r30, func(r *record) string { return r.harness }),
			"byModel":   entityRows(r30, func(r *record) string { return r.model }),
			"byProject": entityRows(r30, func(r *record) string { return r.project }),
		},
	}
}

// ForgetSession removes the observations of one session (late hidden-project discovery).
func (w *Tracker) ForgetSession(sid string) {
	defer func() { _ = recover() }()
	id := jsx.Head(sid, maxSid)
	if id == "" {
		return
	}
	w.sessions.Delete(id)
	if !slices.ContainsFunc(w.records, func(r record) bool { return r.sid == id }) {
		return
	}
	kept := w.records[:0]
	for _, r := range w.records {
		at := -1
		if r.sid != id {
			at = len(kept)
			kept = append(kept, r)
		}
		if r.key != "" {
			w.held[r.key] = at
		}
	}
	w.records = kept
}
