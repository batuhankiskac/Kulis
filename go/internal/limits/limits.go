// Package limits: plan limits from LOCAL data only (official readings where a
// harness stores one, calibrated estimates where it does not, request-rate counters for capped free providers, and
// plan value), plus loadLimitsConfig, the ~/.claude.json account reader, the network switches and the
// /api/summary flattening.
//
// This package never fetches and never reads credentials: live readings are fetched by internal/livelimits and
// handed in through Limits.IngestLive. Payload shape: docs/PROTOCOL.md (/api/limits). Views are plain map[string]any / []any.
// A Limits value is safe for concurrent use (one mutex).
package limits

import (
	"cmp"
	"encoding/json"
	"maps"
	"math"
	"slices"
	"sort"
	"strconv"
	"sync"
	"time"

	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/planning"
)

const (
	minMs = 60_000.0
	hour  = 3_600_000.0
	day   = 86_400_000.0
	// LiveFreshMs: a live reading younger than this is labelled source:"live"; older ones count as cached.
	LiveFreshMs    = 15 * minMs
	freshMs        = 5 * minMs
	planWindowMs   = 2 * hour
	minCalPct      = 3.0
	maxSamples     = 12
	sameInstanceMs = 10 * minMs
	keepUsageMs    = 35 * day
	maxRecent      = 200
)

// Usage is one priced usage record (stats.addUsage's input): idempotent per Key (replace semantics).
type Usage struct {
	Key              string
	Ts               float64
	Harness          string
	Provider         string
	APIEquivalentUsd float64
}

// Options configure New (createLimits).
type Options struct {
	Now               func() float64
	Config            *Config
	State             any // a previously exported state (any JSON-encodable value, e.g. ExportState() or history.json's limits)
	ReadClaudeAccount func() *Account
	DataSince         *float64 // oldest instant the local usage ledger is complete from; nil: now - 30 d
}

// ComputeOptions are compute()'s options.
type ComputeOptions struct {
	Present          func(harness string) bool // the harness is installed (adapter not absent)
	MedianSessionUsd map[string]float64        // typical priced session cost per provider ("claude", "codex")
}

type usageRec struct {
	ts       float64
	seq      uint64
	groups   []string
	provider string
	api      float64
}

type series struct{ ts, pre []float64 }

type sample struct {
	at, usdPerPct float64
	tier          string
	resetsAt      float64 // NaN = absent
}

type rejected struct {
	at  float64
	why string
}

type codexWin struct{ usedPct, windowMinutes, resetsAt float64 }

type codexReading struct {
	ts                 float64
	planType           *string
	primary, secondary *codexWin
	origin             string
}

func (r *codexReading) at() float64 { return r.ts }

func (r *codexReading) window(id string) (pct, resetsAt float64, ok bool) {
	if w := r.win(id); w != nil {
		return w.usedPct, w.resetsAt, true
	}
	return 0, 0, false
}

func (r *codexReading) win(id string) *codexWin {
	if id == "primary" {
		return r.primary
	}
	return r.secondary
}

type goWin struct{ pct, resetsAt float64 }

type goReading struct {
	ts      float64
	windows map[string]goWin
}

func (r *goReading) at() float64 { return r.ts }

func (r *goReading) window(id string) (pct, resetsAt float64, ok bool) {
	w, ok := r.windows[id]
	return w.pct, w.resetsAt, ok
}

func (r *ClaudeReading) at() float64 { return r.FetchedAtMs }

func (r *ClaudeReading) window(id string) (pct, resetsAt float64, ok bool) {
	w, ok := r.Windows[id]
	return w.Pct, w.ResetsAt, ok
}

// official is what the three kinds of official readings have in common.
type official interface {
	comparable
	at() float64
	window(id string) (pct, resetsAt float64, ok bool)
}

// readings are one provider's official readings: the one that counts (zero = none) and the latest ones by time.
type readings[R official] struct {
	reading R
	recent  []R
}

// log remembers r; a time it has already is the same moment seen twice.
func (o *readings[R]) log(r R) {
	if slices.ContainsFunc(o.recent, func(x R) bool { return x.at() == r.at() }) {
		return
	}
	o.recent = append(o.recent, r)
	slices.SortStableFunc(o.recent, func(a, b R) int { return cmp.Compare(a.at(), b.at()) })
	if n := len(o.recent); n > maxRecent {
		o.recent = slices.Clone(o.recent[n-maxRecent:])
	}
}

// windowSamples are the percentages of the window instance that ends at reset in the readings of the last hours.
func (o *readings[R]) windowSamples(id string, at, reset float64) []planning.Sample {
	var out []planning.Sample
	for _, x := range o.recent {
		if pct, resetsAt, ok := x.window(id); ok && x.at() >= at-planWindowMs && planning.SameWindow(resetsAt, reset) {
			out = append(out, planning.Sample{Ts: x.at(), UsedPct: pct, ResetsAt: nan})
		}
	}
	return out
}

// offer logs r and makes it the reading that counts when it is newer. Reports whether it did.
func offer[R official](l *Limits, o *readings[R], r R) bool {
	o.log(r)
	var none R
	if o.reading != none && !l.replaces(r.at(), o.reading.at(), false) {
		return false
	}
	o.reading = r
	return true
}

// Limits is createLimits()'s engine.
type Limits struct {
	mu          sync.Mutex
	now         func() float64
	horizon     float64
	providers   map[string]any
	providerIDs []string
	rates       []map[string]any
	readAccount func() *Account

	usage   map[string]*usageRec
	seq     uint64
	anon    uint64
	version int64
	cache   struct {
		version int64
		at      float64
		by      map[string]*series
	}
	groupsMemo map[string][]string
	ready      bool

	claude struct {
		readings[*ClaudeReading]
		samples    map[string][]sample
		tier       string
		calibrated []float64
		rejected   *rejected
	}
	codex    readings[*codexReading]
	gor      readings[*goReading]
	matchers []matcher
}

type matcher struct {
	id    string
	rules []map[string]any
}

// New is createLimits({now, config, state, readClaudeAccount, dataSince}).
func New(o Options) *Limits {
	l := &Limits{now: o.Now, readAccount: o.ReadClaudeAccount, usage: map[string]*usageRec{}, groupsMemo: map[string][]string{}}
	if l.now == nil {
		l.now = jsx.NowMs
	}
	if l.readAccount == nil {
		l.readAccount = func() *Account { return nil }
	}
	if o.DataSince != nil && jsx.IsFinite(*o.DataSince) {
		l.horizon = *o.DataSince
	} else {
		l.horizon = l.now() - 30*day
	}
	if o.Config != nil {
		l.providers = o.Config.Providers
		l.providerIDs = o.Config.ProviderIDs
		l.rates = o.Config.Rates
	}
	if l.providers == nil {
		l.providers = map[string]any{}
	}
	if len(l.providerIDs) != len(l.providers) {
		l.providerIDs = slices.Sorted(maps.Keys(l.providers))
	}
	l.cache.version = -1
	l.claude.samples = map[string][]sample{"five_hour": {}, "seven_day": {}}
	l.claude.calibrated = []float64{}
	l.loadState(o.State)
	for _, id := range l.providerIDs {
		m := matcher{id: id}
		if p := asMap(l.providers[id]); p != nil {
			if rs, ok := p["usage"].([]any); ok {
				for _, r := range rs {
					if rm := asMap(r); rm != nil {
						m.rules = append(m.rules, rm)
					}
				}
			}
		}
		l.matchers = append(l.matchers, m)
	}
	return l
}

// loadState validates a persisted state (our own file, but still untrusted input).
func (l *Limits) loadState(state any) {
	defer func() { _ = recover() }() // ignore a bad state
	if state == nil {
		return
	}
	b, err := json.Marshal(state)
	if err != nil {
		return
	}
	var s any
	if json.Unmarshal(b, &s) != nil {
		return
	}
	root := asMap(s)
	if c := asMap(root["claude"]); c != nil {
		for _, w := range claudeWindows {
			xs, _ := asMap(c["samples"])[w].([]any)
			out := []sample{}
			for _, xv := range xs {
				x := asMap(xv)
				if x == nil || !truthy(numOf(x["at"])) || !(numOf(x["usdPerPct"]) > 0) {
					continue
				}
				sm := sample{at: numOf(x["at"]), usdPerPct: numOf(x["usdPerPct"]), resetsAt: nan}
				if t, ok := x["tier"].(string); ok {
					sm.tier = t
				}
				if truthy(numOf(x["resetsAt"])) {
					sm.resetsAt = numOf(x["resetsAt"])
				}
				out = append(out, sm)
			}
			if len(out) > maxSamples {
				out = out[len(out)-maxSamples:]
			}
			l.claude.samples[w] = out
		}
		if r := asMap(c["reading"]); r != nil && truthy(numOf(r["fetchedAtMs"])) {
			rd := &ClaudeReading{FetchedAtMs: numOf(r["fetchedAtMs"]), Windows: map[string]ClaudeWindow{}, LocalShare: numOf(r["localShare"])}
			if o, ok := r["origin"].(string); ok {
				rd.Origin = o
			}
			for k, wv := range asMap(r["windows"]) {
				w := asMap(wv)
				if w == nil || !jsx.IsFinite(numOf(w["pct"])) {
					continue
				}
				rd.Windows[k] = ClaudeWindow{Pct: numOf(w["pct"]), ResetsAt: numOf(w["resetsAt"]), StartedAt: numOf(w["startedAt"])}
			}
			l.claude.reading = rd
		}
		if t, ok := c["tier"].(string); ok {
			l.claude.tier = t
		}
		if xs, ok := c["calibrated"].([]any); ok {
			out := []float64{}
			for _, x := range xs {
				if truthy(numOf(x)) {
					out = append(out, numOf(x))
				}
			}
			if len(out) > 50 {
				out = out[len(out)-50:]
			}
			l.claude.calibrated = out
		}
		if rj := asMap(c["rejected"]); rj != nil {
			if why, ok := rj["why"].(string); ok && truthy(numOf(rj["at"])) {
				l.claude.rejected = &rejected{at: numOf(rj["at"]), why: why}
			}
		}
	}
	if x := asMap(root["codex"]); x != nil {
		if r := asMap(x["reading"]); r != nil && truthy(numOf(r["ts"])) {
			cr := &codexReading{ts: numOf(r["ts"]), primary: savedCodexWin(r["primary"]), secondary: savedCodexWin(r["secondary"])}
			if p, ok := r["planType"].(string); ok {
				cr.planType = &p
			}
			if o, ok := r["origin"].(string); ok {
				cr.origin = o
			}
			l.codex.reading = cr
		}
	}
	if g := asMap(root["opencodeGo"]); g != nil {
		if r := asMap(g["reading"]); r != nil && truthy(numOf(r["ts"])) {
			if ws := savedGoWindows(r["windows"]); ws != nil {
				l.gor.reading = &goReading{ts: numOf(r["ts"]), windows: ws}
			}
		}
	}
}

// ---------------------------------------------------------------- readings

func codexWinOf(x *event.LimitWindow, strict bool) *codexWin {
	if x == nil || !jsx.IsFinite(x.UsedPct) || !jsx.IsFinite(x.WindowMinutes) || x.WindowMinutes <= 0 {
		return nil
	}
	if strict && (x.UsedPct < 0 || x.UsedPct > 100) {
		return nil
	}
	return &codexWin{usedPct: x.UsedPct, windowMinutes: x.WindowMinutes, resetsAt: numOf(x.ResetsAt)}
}

// savedCodexWin reads a window from a persisted state.
func savedCodexWin(v any) *codexWin {
	x := asMap(v)
	if x == nil {
		return nil
	}
	return codexWinOf(&event.LimitWindow{UsedPct: numOf(x["usedPct"]), WindowMinutes: numOf(x["windowMinutes"]), ResetsAt: jsx.Ptr(numOf(x["resetsAt"]))}, false)
}

// claudeWindows are the Claude windows in display order.
var claudeWindows = []string{"five_hour", "seven_day"}

// goWindows lists the OpenCode Go windows: id, label, fixed length in ms (0 = the calendar-month window).
var goWindows = []struct {
	id, label string
	fixed     float64
}{{"rolling", "5-hour", 5 * hour}, {"weekly", "Weekly", 7 * day}, {"monthly", "Monthly", 0}}

// goWindowsOf keeps the known windows with a valid percentage; nil when there is none.
func goWindowsOf(ws map[string]event.PlanWindow) map[string]goWin {
	out := map[string]goWin{}
	for _, g := range goWindows {
		if x, ok := ws[g.id]; ok && validPct(x.Pct) {
			out[g.id] = goWin{pct: x.Pct, resetsAt: numOf(x.ResetsAt)}
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func validPct(p float64) bool { return p >= 0 && p <= 100 }

// savedGoWindows reads the windows from a persisted state.
func savedGoWindows(v any) map[string]goWin {
	ws := map[string]event.PlanWindow{}
	for id, x := range asMap(v) {
		if w := asMap(x); w != nil {
			ws[id] = event.PlanWindow{Pct: numOf(w["pct"]), ResetsAt: jsx.Ptr(numOf(w["resetsAt"]))}
		}
	}
	return goWindowsOf(ws)
}

// addMonthsUtc is t shifted by n calendar months in UTC, the day clamped to the target month's length.
func addMonthsUtc(t float64, n int) float64 {
	d := time.UnixMilli(int64(t)).UTC()
	first := time.Date(d.Year(), d.Month()+time.Month(n), 1, d.Hour(), d.Minute(), d.Second(), d.Nanosecond(), time.UTC)
	dim := time.Date(first.Year(), first.Month()+1, 0, 0, 0, 0, 0, time.UTC).Day()
	dd := d.Day()
	if dd > dim {
		dd = dim
	}
	return float64(time.Date(first.Year(), first.Month(), dd, d.Hour(), d.Minute(), d.Second(), d.Nanosecond(), time.UTC).UnixMilli())
}

func windowLabel(minutes float64) string {
	switch {
	case minutes == 300:
		return "5-hour"
	case minutes == 10080:
		return "Weekly"
	case minutes >= 40320 && minutes <= 44640:
		return "Monthly"
	case math.Mod(minutes, 1440) == 0:
		return jsx.NumString(minutes/1440) + "-day"
	case math.Mod(minutes, 60) == 0:
		return jsx.NumString(minutes/60) + "-hour"
	}
	return jsx.NumString(minutes) + "-minute"
}

func ageText(ms float64) string {
	if !jsx.IsFinite(ms) || ms < 0 {
		return "unknown time"
	}
	if ms < hour {
		return jsx.NumString(math.Max(1, jsx.Round(ms/minMs))) + " min"
	}
	if ms < 2*day {
		return jsx.NumString(jsx.Round(ms/hour)) + " h"
	}
	return jsx.NumString(jsx.Round(ms/day)) + " d"
}

// sourceOf is the source label of a window. Invariant: estimated:true never carries source "live".
func sourceOf(estimated, live bool, ageMs float64, rolled bool) string {
	if live && !estimated && jsx.IsFinite(ageMs) && ageMs < LiveFreshMs {
		return "live"
	}
	if live && !rolled {
		return "cached"
	}
	if estimated {
		return "estimated"
	}
	return "cached"
}

func median(xs []float64) float64 {
	if len(xs) == 0 {
		return nan
	}
	s := append([]float64(nil), xs...)
	sort.Float64s(s)
	m := len(s) >> 1
	if len(s)%2 == 1 {
		return s[m]
	}
	return (s[m-1] + s[m]) / 2
}

// future: a stamp more than a minute ahead of the clock (see replaces).
func (l *Limits) future(t float64) bool { return t > l.now()+60_000 }

// replaces: newest wins, but a future-stamped current reading loses to any non-future one, and a future-stamped
// candidate never replaces a non-future current reading.
func (l *Limits) replaces(next, cur float64, orEqual bool) bool {
	if !jsx.IsFinite(cur) {
		return true
	}
	newer := next > cur
	if orEqual {
		newer = next >= cur
	}
	if l.future(cur) {
		return !l.future(next) || newer
	}
	return !l.future(next) && newer
}

// ---------------------------------------------------------------- usage ledger

func (l *Limits) groupsOf(harness, provider string) []string {
	h, pv := norm(harness), norm(provider)
	key := h + "\x00" + pv
	if g, ok := l.groupsMemo[key]; ok {
		return g
	}
	out := []string{}
	for _, m := range l.matchers {
		for _, r := range m.rules {
			rh, hasH := r["harness"]
			rp, hasP := r["provider"]
			if (!hasH || norm(rh) == h) && (!hasP || norm(rp) == pv) {
				out = append(out, m.id)
				break
			}
		}
	}
	if len(l.groupsMemo) < 4096 {
		l.groupsMemo[key] = out
	}
	return out
}

// AddUsage is addUsage(u): idempotent per key (replace semantics), like stats.addUsage.
func (l *Limits) AddUsage(u Usage) {
	l.mu.Lock()
	defer l.mu.Unlock()
	defer func() { _ = recover() }()
	if !jsx.IsFinite(u.Ts) {
		return
	}
	key := u.Key
	if key == "" {
		l.anon++
		key = "anon:" + strconv.FormatUint(l.anon, 10)
	}
	api := 0.0
	if jsx.IsFinite(u.APIEquivalentUsd) && u.APIEquivalentUsd > 0 {
		api = u.APIEquivalentUsd
	}
	rec := &usageRec{ts: u.Ts, groups: l.groupsOf(u.Harness, u.Provider), provider: norm(u.Provider), api: api}
	old, replaced := l.usage[key]
	if replaced {
		rec.seq = old.seq // a JS Map keeps the position of a re-set key
	} else {
		l.seq++
		rec.seq = l.seq
	}
	l.usage[key] = rec
	// A new call in time order extends the cached series; anything else rebuilds them.
	if replaced || l.cache.version != l.version || !l.appendCached(rec) {
		l.version++
	}
}

func (l *Limits) appendCached(rec *usageRec) bool {
	if rec.ts < l.now()-keepUsageMs {
		return false // a rebuild prunes it; an append would keep it
	}
	var hit []*series
	for _, g := range rec.groups {
		c := l.cache.by[g]
		if c == nil {
			continue
		}
		if len(c.ts) > 0 && rec.ts < c.ts[len(c.ts)-1] {
			return false
		}
		hit = append(hit, c)
	}
	for _, c := range hit {
		c.ts = append(c.ts, rec.ts)
		c.pre = append(c.pre, c.pre[len(c.pre)-1]+rec.api)
	}
	return true
}

func (l *Limits) series(group string) *series {
	now := l.now()
	if l.cache.version != l.version || !(math.Abs(now-l.cache.at) < 3600e3) {
		cutoff := now - keepUsageMs
		for k, u := range l.usage {
			if u.ts < cutoff {
				delete(l.usage, k)
			}
		}
		l.version++
		l.cache.version = l.version
		l.cache.at = now
		l.cache.by = map[string]*series{}
	}
	s := l.cache.by[group]
	if s == nil {
		var xs []*usageRec
		for _, u := range l.usage {
			for _, g := range u.groups {
				if g == group {
					xs = append(xs, u)
					break
				}
			}
		}
		sort.Slice(xs, func(i, j int) bool {
			if xs[i].ts != xs[j].ts {
				return xs[i].ts < xs[j].ts
			}
			return xs[i].seq < xs[j].seq
		})
		s = &series{ts: make([]float64, len(xs)), pre: make([]float64, len(xs)+1)}
		for i, x := range xs {
			s.ts[i] = x.ts
			s.pre[i+1] = s.pre[i] + x.api
		}
		l.cache.by[group] = s
	}
	return s
}

func lowerBound(arr []float64, x float64) int {
	return sort.Search(len(arr), func(i int) bool { return arr[i] >= x })
}

// usd is the counted USD with from <= ts <= to (both ends inclusive at epoch-ms magnitude, see the JS note R86-01).
func (l *Limits) usd(group string, from, to float64) float64 {
	s := l.series(group)
	i := lowerBound(s.ts, from+1e-6)
	j := lowerBound(s.ts, to+1e-6)
	if j > i {
		return s.pre[j] - s.pre[i]
	}
	return 0
}

func (l *Limits) firstTs(group string) float64 {
	s := l.series(group)
	if len(s.ts) > 0 {
		return s.ts[0]
	}
	return nan
}

func (l *Limits) firstAfter(group string, t float64) float64 {
	s := l.series(group)
	i := lowerBound(s.ts, t+1e-6)
	if i < len(s.ts) {
		return s.ts[i]
	}
	return nan
}

// ---------------------------------------------------------------- ingest

// Observe is observe(ev): a `limits` event payload from an adapter (currently codex). Keeps the newest reading.
func (l *Limits) Observe(ev event.Event) {
	l.mu.Lock()
	defer l.mu.Unlock()
	defer func() { _ = recover() }()
	lr := ev.Limits
	if lr == nil || lr.Provider != "codex" || !jsx.IsFinite(ev.Ts) {
		return
	}
	l.observeCodex(lr, ev.Ts, "", false)
}

// observeCodex is shared by rollout events and live readings. strict: reject usedPct outside 0..100 (live input).
func (l *Limits) observeCodex(lv *event.LimitsReading, ts float64, origin string, strict bool) bool {
	r := &codexReading{ts: ts, planType: lv.PlanType, primary: codexWinOf(lv.Primary, strict), secondary: codexWinOf(lv.Secondary, strict), origin: origin}
	if strict && r.primary == nil && r.secondary == nil {
		return false
	}
	return offer(l, &l.codex, r)
}

func (l *Limits) observeGo(live map[string]event.PlanWindow, ts float64) bool {
	ws := goWindowsOf(live)
	if ws == nil {
		return false
	}
	return offer(l, &l.gor, &goReading{ts: ts, windows: ws})
}

// IngestLive takes a live official reading (internal/livelimits). Returns true when it became the current reading.
// Invalid percentages are dropped; never panics.
func (l *Limits) IngestLive(provider string, r event.LiveReading, atMs float64) (ok bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	if !truthy(atMs) {
		return false
	}
	for _, p := range officialProviders {
		if p.id == provider {
			return p.ingest(l, r, atMs)
		}
	}
	return false
}

func (l *Limits) ingestCodex(r event.LiveReading, atMs float64) bool {
	return r.Codex != nil && l.observeCodex(r.Codex, atMs, "live", true)
}

func (l *Limits) ingestGo(r event.LiveReading, atMs float64) bool {
	return l.observeGo(r.Windows, atMs)
}

func (l *Limits) ingestClaude(r event.LiveReading, atMs float64) bool {
	windows := map[string]ClaudeWindow{}
	for _, wid := range claudeWindows {
		if x, ok := r.Windows[wid]; ok && validPct(x.Pct) {
			windows[wid] = ClaudeWindow{Pct: x.Pct, ResetsAt: numOf(x.ResetsAt), StartedAt: nan}
		}
	}
	if len(windows) == 0 {
		return false
	}
	l.syncClaudeAccount()
	cur := l.claude.reading
	if cur != nil && !l.replaces(atMs, cur.FetchedAtMs, false) {
		return false
	}
	// The live endpoint has no per-surface breakdown: keep the last known Claude Code share of the weekly limit.
	share := 1.0
	if cur != nil && jsx.IsFinite(cur.LocalShare) {
		share = cur.LocalShare
	}
	l.claude.reading = &ClaudeReading{FetchedAtMs: atMs, Windows: windows, LocalShare: share, Origin: "live"}
	l.claude.log(l.claude.reading)
	return true
}

// MarkReady is markReady(): the initial scan is complete (calibration may start).
func (l *Limits) MarkReady() {
	l.mu.Lock()
	l.ready = true
	l.mu.Unlock()
}

// syncClaudeAccount merges the ~/.claude.json account reading into state (newest wins).
func (l *Limits) syncClaudeAccount() *Account {
	acct := func() (a *Account) {
		defer func() {
			if recover() != nil {
				a = nil
			}
		}()
		return l.readAccount()
	}()
	if acct != nil && acct.Tier != "" {
		l.claude.tier = acct.Tier
	}
	if acct != nil && acct.Reading != nil && (l.claude.reading == nil || l.replaces(acct.Reading.FetchedAtMs, l.claude.reading.FetchedAtMs, true)) {
		l.claude.reading = acct.Reading
	}
	return acct
}
