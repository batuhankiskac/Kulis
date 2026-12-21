// Package trends is the port of src/core/trends.js: pure trend summaries over stats.Daily() rows (no I/O, no clock
// outside the injected At).
//
// Invariants (same as the JS):
//   - Input is the stats.Daily(60+) map ({rows:[DayRow]}) or a bare []any of rows. Rows are sorted by day and
//     malformed entries are skipped; anything missing produces an empty series/comparisons with zero counts and
//     null rates/costs, never a panic and never a fabricated number.
//   - Comparisons d7/d30 compare the last N rows with the N rows immediately before them. Unknown counts are 0;
//     costs/rates/speeds stay null when no row had data. Percent deltas are null when the previous base is
//     null/zero (or the current side is null); point deltas are null when either side is null and are in
//     percentage points.
//   - Per-period cacheHit/speedTps average only non-null daily values: token-weighted when every contributing row
//     has tokens > 0, else calls-weighted when every contributing row has calls > 0, else a plain mean.
//   - Model movers compare current 7d with previous 7d across row.models (union), sorted by current tokens desc,
//     previous tokens desc, name; capped at 10.
package trends

import (
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"kulis/internal/jsx"
)

const (
	maxRows   = 1000
	maxModels = 10
	maxLabel  = 120
)

var dayRe = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)

func finite(f float64) bool { return !math.IsNaN(f) && !math.IsInf(f, 0) }

func num(v any) (float64, bool) {
	var f float64
	switch x := v.(type) {
	case float64:
		f = x
	case float32:
		f = float64(x)
	case int:
		f = float64(x)
	case int64:
		f = float64(x)
	case int32:
		f = float64(x)
	case uint64:
		f = float64(x)
	default:
		return 0, false
	}
	return f, finite(f)
}

func jsRound(x float64) float64 {
	if !finite(x) {
		return x
	}
	f := math.Floor(x)
	if x-f >= 0.5 {
		return f + 1
	}
	return f
}

func r2(x float64) float64 { return jsRound(float64(x*100)) / 100 }
func r9(x float64) float64 { return jsRound(float64(x*1e9)) / 1e9 }

type opt struct {
	v  float64
	ok bool
}

func some(v float64) opt { return opt{v, true} }

func (o opt) json() any {
	if !o.ok {
		return nil
	}
	return o.v
}

func nonNeg(v any) opt {
	n, ok := num(v)
	if ok && n >= 0 {
		return some(n)
	}
	return opt{}
}

func count(v any) float64 { return nonNeg(v).v }

func ratio(v any) opt {
	n := nonNeg(v)
	if !n.ok {
		return n
	}
	return some(math.Min(1, n.v))
}

func label(v any) string {
	switch x := v.(type) {
	case string:
		if s := jsx.Head(x, maxLabel); s != "" {
			return s
		}
		return "unknown"
	default:
		if n, ok := num(v); ok {
			return jsx.Head(jsNumber(n), maxLabel)
		}
	}
	return "unknown"
}

// tokenTotal: tokens.total when components are absent, otherwise the component sum; a bare number is used as is.
func tokenTotal(tokens any) float64 {
	if _, ok := num(tokens); ok {
		return count(tokens)
	}
	m, ok := tokens.(map[string]any)
	if !ok || m == nil {
		return 0
	}
	sum, any_ := 0.0, false
	for _, k := range []string{"in", "out", "cacheRead", "cacheWrite"} {
		if v := nonNeg(m[k]); v.ok {
			sum += v.v
			any_ = true
		}
	}
	if any_ {
		return sum
	}
	return count(m["total"])
}

type modelView struct {
	model  string
	tokens float64
	api    opt
	calls  float64
}

type row struct {
	day                          string
	tokens, calls, errors        float64
	errorRate, api, cache, speed opt
	models                       []modelView
}

func rowView(raw any) *row {
	m, ok := raw.(map[string]any)
	if !ok || m == nil {
		return nil
	}
	day, ok := m["day"].(string)
	if !ok || !dayRe.MatchString(day) {
		return nil
	}
	r := &row{day: day, tokens: tokenTotal(m["tokens"]), calls: count(m["calls"]), errorRate: ratio(m["errorRate"])}
	if e := nonNeg(m["errors"]); e.ok {
		r.errors = e.v
	} else if r.errorRate.ok {
		r.errors = float64(r.calls * r.errorRate.v)
	}
	r.api = nonNeg(m["apiEquivalentUsd"])
	r.cache = ratio(m["cacheHit"])
	r.speed = nonNeg(m["speedTps"])
	if list, ok := m["models"].([]any); ok {
		for _, mv := range list {
			mm, ok := mv.(map[string]any)
			if !ok || mm == nil {
				continue
			}
			r.models = append(r.models, modelView{model: label(mm["model"]), tokens: count(mm["tokens"]), api: nonNeg(mm["apiEquivalentUsd"]), calls: count(mm["calls"])})
		}
	}
	return r
}

func weightedMetric(rows []*row, pick func(*row) opt) opt {
	type val struct{ v, tokens, calls float64 }
	var vals []val
	for _, r := range rows {
		if v := pick(r); v.ok {
			vals = append(vals, val{v.v, r.tokens, r.calls})
		}
	}
	if len(vals) == 0 {
		return opt{}
	}
	all := func(f func(val) bool) bool {
		for _, x := range vals {
			if !f(x) {
				return false
			}
		}
		return true
	}
	if all(func(x val) bool { return x.tokens > 0 }) {
		sum, w := 0.0, 0.0
		for _, x := range vals {
			sum += float64(x.v * x.tokens)
			w += x.tokens
		}
		if w > 0 {
			return some(r9(sum / w))
		}
	}
	if all(func(x val) bool { return x.calls > 0 }) {
		sum, w := 0.0, 0.0
		for _, x := range vals {
			sum += float64(x.v * x.calls)
			w += x.calls
		}
		if w > 0 {
			return some(r9(sum / w))
		}
	}
	sum := 0.0
	for _, x := range vals {
		sum += x.v
	}
	return some(r9(sum / float64(len(vals))))
}

type metrics struct {
	tokens, calls, errors        float64
	api, errorRate, cache, speed opt
}

func (m metrics) view() map[string]any {
	return map[string]any{
		"tokens": m.tokens, "apiEquivalentUsd": m.api.json(), "calls": m.calls, "errors": m.errors,
		"errorRate": m.errorRate.json(), "cacheHit": m.cache.json(), "speedTps": m.speed.json(),
	}
}

func metricsOf(rows []*row) metrics {
	var m metrics
	apiSum, priced, errs := 0.0, false, 0.0
	for _, r := range rows {
		m.tokens += r.tokens
		m.calls += r.calls
		errs += r.errors
		if r.api.ok {
			priced = true
			apiSum += r.api.v
		}
	}
	if priced {
		m.api = some(r9(apiSum))
	}
	m.errors = r9(errs)
	if m.calls > 0 {
		m.errorRate = some(errs / m.calls)
	}
	m.cache = weightedMetric(rows, func(r *row) opt { return r.cache })
	m.speed = weightedMetric(rows, func(r *row) opt { return r.speed })
	return m
}

func pctDelta(cur, prev opt) any {
	if !cur.ok || !prev.ok || prev.v == 0 {
		return nil
	}
	v := float64(((cur.v - prev.v) / prev.v) * 100)
	if !finite(v) {
		return nil
	}
	return r2(v)
}

func pointDelta(cur, prev opt) any {
	if !cur.ok || !prev.ok {
		return nil
	}
	v := float64((cur.v - prev.v) * 100)
	if !finite(v) {
		return nil
	}
	return r2(v)
}

// tail is rows.slice(-n); window is rows.slice(-2n, -n) when len > n.
func tail(rows []*row, n int) []*row {
	if len(rows) <= n {
		return rows
	}
	return rows[len(rows)-n:]
}

func before(rows []*row, n int) []*row {
	if len(rows) <= n {
		return nil
	}
	end := len(rows) - n
	start := len(rows) - 2*n
	if start < 0 {
		start = 0
	}
	return rows[start:end]
}

func comparisonOf(rows []*row, n int) map[string]any {
	cur := metricsOf(tail(rows, n))
	prev := metricsOf(before(rows, n))
	return map[string]any{
		"current":  cur.view(),
		"previous": prev.view(),
		"deltas": map[string]any{
			"tokensPct":    pctDelta(some(cur.tokens), some(prev.tokens)),
			"apiPct":       pctDelta(cur.api, prev.api),
			"callsPct":     pctDelta(some(cur.calls), some(prev.calls)),
			"errorRatePts": pointDelta(cur.errorRate, prev.errorRate),
			"cacheHitPts":  pointDelta(cur.cache, prev.cache),
			"speedPct":     pctDelta(cur.speed, prev.speed),
		},
	}
}

func modelMovers(rows []*row) []any {
	curRows := tail(rows, 7)
	prevRows := before(rows, 7)
	type agg struct {
		model                string
		tokens, prev, apiSum float64
		apiPriced            bool
	}
	byName := map[string]*agg{}
	var order []*agg
	get := func(name string) *agg {
		a := byName[name]
		if a == nil {
			a = &agg{model: name}
			byName[name] = a
			order = append(order, a)
		}
		return a
	}
	curModel := 0.0
	for _, r := range curRows {
		for _, m := range r.models {
			a := get(m.model)
			a.tokens += m.tokens
			curModel += m.tokens
			if m.api.ok {
				a.apiPriced = true
				a.apiSum += m.api.v
			}
		}
	}
	prevModel := 0.0
	for _, r := range prevRows {
		for _, m := range r.models {
			a := get(m.model)
			a.prev += m.tokens
			prevModel += m.tokens
		}
	}
	curTotal := 0.0
	for _, r := range curRows {
		curTotal += r.tokens
	}
	if curTotal <= 0 {
		curTotal = curModel
	}
	prevTotal := 0.0
	for _, r := range prevRows {
		prevTotal += r.tokens
	}
	if prevTotal <= 0 {
		prevTotal = prevModel
	}
	share := func(part, whole float64) float64 {
		if whole > 0 {
			return float64((part / whole) * 100)
		}
		return 0
	}
	sort.SliceStable(order, func(i, j int) bool {
		a, b := order[i], order[j]
		if a.tokens != b.tokens {
			return a.tokens > b.tokens
		}
		if a.prev != b.prev {
			return a.prev > b.prev
		}
		return a.model < b.model
	})
	if len(order) > maxModels {
		order = order[:maxModels]
	}
	out := make([]any, len(order))
	for i, a := range order {
		cs, ps := share(a.tokens, curTotal), share(a.prev, prevTotal)
		var api any
		if a.apiPriced {
			api = r9(a.apiSum)
		}
		out[i] = map[string]any{
			"model": a.model, "tokens": a.tokens, "previousTokens": a.prev,
			"tokenSharePct": r2(cs), "shareDeltaPts": r2(cs - ps), "apiEquivalentUsd": api,
		}
	}
	return out
}

func emptyComparison() map[string]any {
	return comparisonOf(nil, 7)
}

func emptyResult(at float64) map[string]any {
	return map[string]any{
		"generatedAt": at,
		"series":      []any{},
		"comparisons": map[string]any{"d7": emptyComparison(), "d30": emptyComparison()},
		"models":      []any{},
	}
}

// Options for Build. At is the generation time in epoch ms (NaN/Inf = now). SeriesDays is a number or a numeric
// string (nil/junk = 30), clamped to 0..365.
type Options struct {
	At         float64
	SeriesDays any
}

func seriesDays(v any) int {
	raw := math.NaN()
	switch x := v.(type) {
	case string:
		if s := strings.TrimSpace(x); s != "" {
			if f, err := strconv.ParseFloat(s, 64); err == nil {
				raw = f
			}
		}
	default:
		if n, ok := num(v); ok {
			raw = n
		}
	}
	if !finite(raw) {
		return 30
	}
	return int(math.Min(365, math.Max(0, math.Floor(raw))))
}

// Build is buildTrends(daily, {at, seriesDays}): {generatedAt, series, comparisons:{d7,d30}, models}.
func Build(daily any, o Options) (out map[string]any) {
	at := o.At
	if !finite(at) {
		at = jsx.NowMs()
	}
	defer func() {
		if recover() != nil {
			out = emptyResult(at)
		}
	}()
	var raw []any
	switch x := daily.(type) {
	case []any:
		raw = x
	case map[string]any:
		raw, _ = x["rows"].([]any)
	}
	if len(raw) == 0 {
		return emptyResult(at)
	}
	// Sort ascending by day; duplicate labels keep the last entry.
	byDay := map[string]*row{}
	for _, r := range raw {
		if v := rowView(r); v != nil {
			byDay[v.day] = v
		}
	}
	if len(byDay) == 0 {
		return emptyResult(at)
	}
	rows := make([]*row, 0, len(byDay))
	for _, r := range byDay {
		rows = append(rows, r)
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].day < rows[j].day })
	rows = tail(rows, maxRows)

	sd := seriesDays(o.SeriesDays)
	var seriesRows []*row
	if sd > 0 {
		seriesRows = tail(rows, sd)
	}
	series := make([]any, len(seriesRows))
	for i, r := range seriesRows {
		series[i] = map[string]any{
			"day": r.day, "tokens": r.tokens, "apiEquivalentUsd": r.api.json(), "calls": r.calls,
			"errorRate": r.errorRate.json(), "cacheHit": r.cache.json(), "speedTps": r.speed.json(),
		}
	}
	return map[string]any{
		"generatedAt": at,
		"series":      series,
		"comparisons": map[string]any{"d7": comparisonOf(rows, 7), "d30": comparisonOf(rows, 30)},
		"models":      modelMovers(rows),
	}
}

// jsNumber formats f the way JS String(number) does.
func jsNumber(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case f == 0:
		return "0"
	}
	sign := ""
	if f < 0 {
		sign = "-"
		f = -f
	}
	e := strconv.FormatFloat(f, 'e', -1, 64)
	mant, expS, _ := strings.Cut(e, "e")
	digits := strings.Replace(mant, ".", "", 1)
	x, _ := strconv.Atoi(expS)
	k := len(digits)
	n := x + 1
	switch {
	case k <= n && n <= 21:
		return sign + digits + strings.Repeat("0", n-k)
	case 0 < n && n <= 21:
		return sign + digits[:n] + "." + digits[n:]
	case -6 < n && n <= 0:
		return sign + "0." + strings.Repeat("0", -n) + digits
	}
	es := "+"
	ex := n - 1
	if ex < 0 {
		es = "-"
		ex = -ex
	}
	m := digits[:1]
	if k > 1 {
		m += "." + digits[1:]
	}
	return sign + m + "e" + es + strconv.Itoa(ex)
}
