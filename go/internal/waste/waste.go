// Package waste is the in-memory failed / retry / stuck usage tracking behind the Waste report
// (src/core/waste.js: createWasteTracker).
//
// Invariants (same as the JS reference):
//   - Observe accepts one normalized usage observation and never panics. `Key` dedupes observations
//     (bounded map): a repeated key is ignored.
//   - failed = errorStatus != 0 || stopReason == "error"; failed calls are bucketed into one category
//     (rate_limit | auth | server | timeout | network | other). Raw error text is only used for the category.
//   - retry = a call whose session's previous observed usage (by ts) failed and ts - prevTs <= retryWindowMs.
//   - stuck = a call observed while the caller-provided stuck reason was active (repeat | error | burn); the
//     session remembers reason/since until a later observation arrives without stuck.
//   - Unpriced usage still adds calls/tokens but USD sums stay null when nothing in that bucket was priced.
//   - Windows use local calendar days: today, d7 = today + 6 previous days, d30 = today + 29; future-dated
//     observations are excluded. Entity rows cover d30, capped at 50 each. The newest MaxRows observations count.
package waste

import (
	"math"
	"regexp"
	"sort"
	"time"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

const (
	dayMs          = 24 * 60 * 60 * 1000
	maxLabel       = 120
	maxSid         = 120
	maxKey         = 200
	maxEntityRows  = 50
	maxErrText     = 500
	defaultMaxRows = 2500
	defaultMaxSess = 1000
	defaultRetryMs = 10 * 60 * 1000
	hardCap        = 100000
	maxJSDateMs    = 8.64e15
	unknownLabel   = "unknown"
	reasonRepeat   = "repeat"
	reasonError    = "error"
	reasonBurn     = "burn"
)

func fin(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }

func finNonNeg(p *float64) float64 {
	if p != nil && fin(*p) && *p >= 0 {
		return *p
	}
	return math.NaN()
}

func r9(x float64) float64 { return math.Floor(float64(x*1e9)+0.5) / 1e9 }

func label(v string) string {
	if v == "" {
		return unknownLabel
	}
	return jsx.Head(v, maxLabel)
}

func validReason(r string) bool { return r == reasonRepeat || r == reasonError || r == reasonBurn }

// Stuck is the caller's active stuck verdict for the session (insights.stuck): Reason repeat|error|burn
// (anything else is ignored), Since nil = observation ts, Cost nil = unknown.
type Stuck struct {
	Reason string
	Since  *float64
	Cost   *float64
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
	Stuck            *Stuck
	Cost             *float64
}

var (
	ws        = `[\s\p{Zs}\x{FEFF}\x{2028}\x{2029}]`
	reRate    = regexp.MustCompile(`(?i)rate(?:` + ws + `|[_-])?limit|too many requests|quota|throttl`)
	reAuth    = regexp.MustCompile(`(?i)unauthori[sz]ed|forbidden|invalid api key|api(?:` + ws + `|[_-])?key|authenticat|permission denied`)
	reTimeout = regexp.MustCompile(`(?i)time(d)?(?:` + ws + `|-)?out|etimedout|deadline exceeded`)
	reNetwork = regexp.MustCompile(`(?i)network|econn(reset|refused|aborted)|enotfound|eai_again|\bdns\b|socket hang up|fetch failed|connection (reset|refused|closed|error)|offline`)
	reServer  = regexp.MustCompile(`(?i)overloaded|internal server|bad gateway|service unavailable|server error`)
)

// categoryOf classifies a failed call using the status first, then the text; never returns raw text.
func categoryOf(status *int, errorText string) string {
	if status != nil {
		st := *status
		switch {
		case st == 429:
			return "rate_limit"
		case st == 401 || st == 403:
			return "auth"
		case st == 408:
			return "timeout"
		case st >= 500 && st <= 599:
			return "server"
		}
	}
	txt := jsx.Head(errorText, maxErrText)
	switch {
	case reRate.MatchString(txt):
		return "rate_limit"
	case reAuth.MatchString(txt):
		return "auth"
	case reTimeout.MatchString(txt):
		return "timeout"
	case reNetwork.MatchString(txt):
		return "network"
	case reServer.MatchString(txt):
		return "server"
	}
	return "other"
}

// localDayNum is the local calendar day index (UTC-epoch days of the local Y/M/D); ok=false for invalid ts.
func localDayNum(ts float64) (int64, bool) {
	if !fin(ts) || math.Abs(ts) > maxJSDateMs {
		return 0, false
	}
	t := time.UnixMilli(int64(math.Floor(ts))).In(time.Local)
	y, m, d := t.Date()
	return time.Date(y, m, d, 0, 0, 0, 0, time.UTC).Unix() / 86400, true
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
	stuck                   string // "" = null
}

type sessState struct {
	id         string
	lastTs     float64 // NaN = null
	lastFailed bool
	reason     string
	since      float64 // NaN = null
	cost       float64 // NaN = null
	prev, next *sessState
}

// Options configures New. Zero/invalid values use the JS defaults (2500 rows, 1000 sessions, 10 min retries).
// RetryWindowMs nil = default (0 is a valid window).
type Options struct {
	Now           func() float64
	MaxRows       float64
	MaxSessions   float64
	RetryWindowMs *float64
}

// Tracker is the waste tracker. Not safe for concurrent use.
type Tracker struct {
	now                       func() float64
	rowsCap, sessCap, keysCap int
	retryMs                   float64
	records                   []record
	seen                      map[string]struct{}
	held                      map[string]int // key -> index in records (-1 = forgotten): never counted again, also when gone from seen
	seenRing                  []string
	seenHead                  int
	sessions                  map[string]*sessState
	head, tail                *sessState // LRU order: head = least recently touched
}

func capInt(v float64, dflt int) int {
	if fin(v) && v > 0 {
		return int(math.Min(hardCap, math.Floor(v)))
	}
	return dflt
}

// New is createWasteTracker.
func New(o Options) *Tracker {
	now := o.Now
	if now == nil {
		now = jsx.NowMs
	}
	retry := float64(defaultRetryMs)
	if o.RetryWindowMs != nil && fin(*o.RetryWindowMs) && *o.RetryWindowMs >= 0 {
		retry = *o.RetryWindowMs
	}
	rows := capInt(o.MaxRows, defaultMaxRows)
	return &Tracker{now: now, rowsCap: rows, sessCap: capInt(o.MaxSessions, defaultMaxSess), keysCap: max(1000, rows*4),
		retryMs: retry, seen: map[string]struct{}{}, held: map[string]int{}, sessions: map[string]*sessState{}}
}

func (w *Tracker) unlink(s *sessState) {
	if s.prev != nil {
		s.prev.next = s.next
	} else {
		w.head = s.next
	}
	if s.next != nil {
		s.next.prev = s.prev
	} else {
		w.tail = s.prev
	}
	s.prev, s.next = nil, nil
}

func (w *Tracker) pushBack(s *sessState) {
	s.prev = w.tail
	if w.tail != nil {
		w.tail.next = s
	} else {
		w.head = s
	}
	w.tail = s
}

func (w *Tracker) rememberKey(key string) bool {
	if _, ok := w.seen[key]; ok {
		return false
	}
	w.seen[key] = struct{}{}
	if len(w.seenRing) < w.keysCap {
		w.seenRing = append(w.seenRing, key)
	} else {
		delete(w.seen, w.seenRing[w.seenHead])
		w.seenRing[w.seenHead] = key
		w.seenHead = (w.seenHead + 1) % w.keysCap
	}
	return true
}

// Observe records one usage observation. Never panics.
func (w *Tracker) Observe(info Obs) {
	defer func() { _ = recover() }()
	ts := info.Ts
	if !fin(ts) {
		return
	}
	key := jsx.Head(info.Key, maxKey)
	if key != "" {
		if _, ok := w.held[key]; ok || !w.rememberKey(key) {
			return
		}
		w.held[key] = len(w.records)
	}
	sid := jsx.Head(info.Sid, maxSid)
	tokens, api, billed := amounts(&info)
	failed, kind := outcome(&info)
	reason := ""
	since, stuckCost := math.NaN(), math.NaN()
	if st := info.Stuck; st != nil && validReason(st.Reason) {
		reason = st.Reason
		if st.Since != nil && fin(*st.Since) {
			since = *st.Since
		}
		stuckCost = finNonNeg(st.Cost)
	} else if st != nil {
		stuckCost = finNonNeg(st.Cost)
	}
	cost := finNonNeg(info.Cost)
	if math.IsNaN(cost) {
		cost = stuckCost
	}

	retry := false
	if sid != "" {
		st := w.sessions[sid]
		if st == nil {
			if len(w.sessions) >= w.sessCap && w.head != nil {
				old := w.head
				w.unlink(old)
				delete(w.sessions, old.id)
			}
			st = &sessState{id: sid, lastTs: math.NaN(), since: math.NaN(), cost: math.NaN()}
			w.sessions[sid] = st
		} else {
			w.unlink(st) // LRU touch so active sessions are evicted after idle ones
		}
		w.pushBack(st)
		if !math.IsNaN(st.lastTs) && st.lastFailed && ts >= st.lastTs && ts-st.lastTs <= w.retryMs {
			retry = true
		}
		if math.IsNaN(st.lastTs) || ts >= st.lastTs {
			st.lastTs = ts
			st.lastFailed = failed
		}
		if reason != "" {
			if st.reason != reason {
				st.reason = reason
				if fin(since) && since <= ts {
					st.since = since
				} else {
					st.since = ts
				}
				st.cost = math.NaN()
			} else if math.IsNaN(st.since) {
				st.since = ts
			}
			if fin(cost) {
				st.cost = cost
			}
		} else if st.reason != "" {
			st.reason, st.since, st.cost = "", math.NaN(), math.NaN()
		}
	}

	w.records = append(w.records, record{key: key, ts: ts, sid: sid, harness: label(info.Harness), model: label(info.Model), project: label(info.Project),
		tokens: tokens, api: api, billed: billed, failed: failed, kind: kind, retry: retry, stuck: reason})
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
		return true, categoryOf(info.ErrorStatus, info.ErrorText)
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
	if fin(info.Ts) && info.Ts != r.ts {
		r.ts, r.stuck = info.Ts, ""
		if info.Stuck != nil && validReason(info.Stuck.Reason) {
			r.stuck = info.Stuck.Reason
		}
	}
	// The next call of the session is a retry when this one failed after all.
	if s := w.sessions[r.sid]; s != nil && (math.IsNaN(s.lastTs) || r.ts >= s.lastTs) {
		s.lastTs, s.lastFailed = r.ts, r.failed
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
		return r9(sum)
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
			if fin(r.api) {
				failedPriced++
				failedApi += r.api
			} else {
				failedUnpriced++
			}
			if fin(r.billed) {
				failedBilledN++
				failedBilled += r.billed
			}
			k := r.kind
			if k == "" {
				k = "other"
			}
			c := cats[k]
			if c == nil {
				c = &cat{kind: k}
				cats[k] = c
				catOrder = append(catOrder, k)
			}
			c.calls++
			c.tokens += r.tokens
			if fin(r.api) {
				c.priced++
				c.api += r.api
			}
		}
		if r.retry {
			retryCalls++
			retryTokens += r.tokens
			if fin(r.api) {
				retryPriced++
				retryApi += r.api
			}
		}
		if r.stuck != "" {
			stuckCalls++
			stuckTokens += r.tokens
			if fin(r.api) {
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
			if fin(r.api) {
				a.failedPriced++
				a.failedApi += r.api
			} else {
				a.failedUnpriced++
			}
		}
		if r.retry {
			a.retryCalls++
			if fin(r.api) {
				a.retryPriced++
				a.retryApi += r.api
			}
		}
		if r.stuck != "" {
			a.stuckCalls++
			if fin(r.api) {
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

func (w *Tracker) safeNow() (t float64) {
	defer func() {
		if recover() != nil {
			t = math.NaN()
		}
	}()
	return w.now()
}

// Snapshot is the API view {generatedAt, windows: {today, d7, d30}, rows: {byHarness, byModel, byProject},
// stuck: {active, reasons, sessions}}. A non-finite at falls back to now(). (app.js: waste.snapshot(now); the app
// then replaces `stuck` with the live insights view.)
func (w *Tracker) Snapshot(at float64) map[string]any {
	ref := at
	if !fin(ref) {
		ref = w.safeNow()
	}
	if !fin(ref) {
		ref = jsx.NowMs()
	}
	w.trimRecords()
	r30, r7, rToday := []*record{}, []*record{}, []*record{}
	if today, ok := localDayNum(ref); ok {
		for i := range w.records {
			r := &w.records[i]
			d, ok := localDayNum(r.ts)
			if !ok || d < today-29 || d > today {
				continue
			}
			r30 = append(r30, r)
			if d >= today-6 {
				r7 = append(r7, r)
			}
			if d == today {
				rToday = append(rToday, r)
			}
		}
	}
	type active struct {
		id, reason string
		since      float64
		cost       float64
	}
	act := []active{}
	reasons := map[string]any{reasonRepeat: 0, reasonError: 0, reasonBurn: 0}
	counts := map[string]int{}
	for s := w.head; s != nil; s = s.next {
		if s.reason == "" {
			continue
		}
		counts[s.reason]++
		act = append(act, active{s.id, s.reason, s.since, s.cost})
	}
	for k, v := range counts {
		reasons[k] = v
	}
	sinceKey := func(v float64) float64 {
		if math.IsNaN(v) {
			return 0
		}
		return v
	}
	sort.SliceStable(act, func(i, j int) bool {
		a, b := sinceKey(act[i].since), sinceKey(act[j].since)
		if a != b {
			return a > b
		}
		return act[i].id < act[j].id
	})
	sessions := make([]any, 0, len(act))
	for _, a := range act {
		var since, cost any
		if fin(a.since) {
			since = a.since
		}
		if fin(a.cost) {
			cost = r9(a.cost)
		}
		sessions = append(sessions, map[string]any{"id": a.id, "reason": a.reason, "since": since, "cost": cost})
	}
	return map[string]any{
		"generatedAt": ref,
		"windows":     map[string]any{"today": windowOf(rToday), "d7": windowOf(r7), "d30": windowOf(r30)},
		"rows": map[string]any{
			"byHarness": entityRows(r30, func(r *record) string { return r.harness }),
			"byModel":   entityRows(r30, func(r *record) string { return r.model }),
			"byProject": entityRows(r30, func(r *record) string { return r.project }),
		},
		"stuck": map[string]any{"active": len(sessions), "reasons": reasons, "sessions": sessions},
	}
}

// ForgetSession removes observations and stuck state for one session (late hidden-project discovery).
func (w *Tracker) ForgetSession(sid string) {
	defer func() { _ = recover() }()
	id := jsx.Head(sid, maxSid)
	if id == "" {
		return
	}
	if s := w.sessions[id]; s != nil {
		w.unlink(s)
		delete(w.sessions, id)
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
