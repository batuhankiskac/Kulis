package stats

import (
	"math"
	"reflect"
	"sort"

	"kulis/internal/jsx"
	"kulis/internal/ordmap"
	"kulis/internal/perf"
)

// Same reports whether two Compute results are the same memoized value (the app skips re-serialising then).
func Same(a, b map[string]any) bool {
	return a != nil && b != nil && reflect.ValueOf(a).UnsafePointer() == reflect.ValueOf(b).UnsafePointer()
}

type agg struct {
	in, out, cacheRead, cacheWrite, total float64
	api, billed, calls, priced            float64
}

func (a *agg) add(b *bucket) {
	a.in += b.in
	a.out += b.out
	a.cacheRead += b.cacheRead
	a.cacheWrite += b.cacheWrite
	a.total += b.in + b.out + b.cacheRead + b.cacheWrite
	a.api += b.api
	a.billed += b.billed
	a.calls += b.calls
	if b.hasPriced {
		a.priced += b.priced
	} else {
		a.priced += b.calls // archives written before the count existed: treated as priced
	}
}

func tokView(in, out, cr, cw float64) map[string]any {
	return map[string]any{"in": in, "out": out, "cacheRead": cr, "cacheWrite": cw, "total": in + out + cr + cw}
}

// finish: apiEquivalentUsd is null when calls exist but none was priced; partial marks a priced/unpriced mix.
func (a *agg) finish(o map[string]any) map[string]any {
	o["tokens"] = map[string]any{"in": a.in, "out": a.out, "cacheRead": a.cacheRead, "cacheWrite": a.cacheWrite, "total": a.total}
	if a.calls > 0 && a.priced == 0 {
		o["apiEquivalentUsd"] = nil
	} else {
		o["apiEquivalentUsd"] = jsx.RoundTo(a.api, 1e9)
	}
	o["billedUsd"] = jsx.RoundTo(a.billed, 1e9)
	o["calls"] = a.calls
	if a.priced > 0 && a.priced < a.calls {
		o["partial"] = true
	}
	return o
}

func usdOr(v any) float64 {
	if f, ok := v.(float64); ok {
		return f
	}
	return -1
}

func (s *Stats) sessionCounts(eff *effData, harness string, minDay, maxDay float64) (float64, float64) {
	var roots, agents float64
	for _, c := range eff.counts.All() {
		if c.harness != harness || float64(c.day) < minDay || float64(c.day) > maxDay {
			continue
		}
		roots += c.roots
		agents += c.agents
	}
	return roots, agents
}

func (s *Stats) breakdown(eff *effData, minDay, maxDay float64) map[string]any {
	out := map[string]any{}
	for _, dim := range []string{"model", "provider", "project", "harness"} {
		m := &ordmap.Map[string, *agg]{}
		for _, b := range eff.buckets {
			if float64(b.day) < minDay || float64(b.day) > maxDay {
				continue
			}
			var name string
			switch dim {
			case "model":
				name = b.model
			case "provider":
				name = b.provider
			case "project":
				name = b.project
			default:
				name = b.harness
			}
			a, ok := m.Get(name)
			if !ok {
				a = &agg{}
				m.Set(name, a)
			}
			a.add(b)
		}
		if dim == "harness" {
			for _, c := range eff.counts.All() {
				if float64(c.day) < minDay || float64(c.day) > maxDay || c.agents == 0 {
					continue
				}
				if !m.Has(c.harness) {
					m.Set(c.harness, &agg{})
				}
			}
		}
		rows := make([]map[string]any, 0, m.Len())
		for name, a := range m.All() {
			o := a.finish(map[string]any{"name": name})
			if dim == "harness" {
				r, ag := s.sessionCounts(eff, name, minDay, maxDay)
				o["sessions"], o["agents"] = r, ag
			}
			rows = append(rows, o)
		}
		sort.SliceStable(rows, func(i, j int) bool {
			x, y := rows[i], rows[j]
			if d := usdOr(y["apiEquivalentUsd"]) - usdOr(x["apiEquivalentUsd"]); d != 0 {
				return d < 0
			}
			tx := x["tokens"].(map[string]any)["total"].(float64)
			ty := y["tokens"].(map[string]any)["total"].(float64)
			if ty != tx {
				return ty-tx < 0
			}
			return jsx.Less(x["name"].(string), y["name"].(string))
		})
		arr := make([]any, len(rows))
		for i, r := range rows {
			arr[i] = r
		}
		out[dim] = arr
	}
	return out
}

type derived struct {
	version                                 int64
	today                                   int64
	peak, longest, most, biggest, bestCache map[string]any
}

func (s *Stats) derived(today int64) *derived {
	if s.der != nil && s.der.version == s.version && s.der.today == today {
		return s.der
	}
	future := func(ts float64) bool { return jsx.IsFinite(ts) && s.dayOf(ts) > today }
	futureSession := func(x *sessRec) bool { return future(x.startedAt) || future(x.lastActivityAt) }
	type evt struct {
		t float64
		d int
	}
	var ev []evt
	for _, x := range s.sessions.All() {
		if !jsx.IsFinite(x.startedAt) || futureSession(x) {
			continue
		}
		end := x.startedAt
		if jsx.IsFinite(x.lastActivityAt) {
			end = math.Max(x.lastActivityAt, x.startedAt)
		}
		ev = append(ev, evt{x.startedAt, 1}, evt{end, -1})
	}
	sort.SliceStable(ev, func(i, j int) bool {
		if ev[i].t != ev[j].t {
			return ev[i].t < ev[j].t
		}
		return ev[i].d > ev[j].d
	})
	cur := 0
	var peak map[string]any
	peakCount := 0
	for _, e := range ev {
		cur += e.d
		if peak == nil || cur > peakCount {
			peakCount = cur
			peak = map[string]any{"count": float64(cur), "ts": e.t}
		}
	}
	var longest map[string]any
	longestD := 0.0
	treeCount := &ordmap.Map[string, float64]{}
	for _, x := range s.sessions.All() {
		if jsx.IsFinite(x.startedAt) && jsx.IsFinite(x.lastActivityAt) && !futureSession(x) {
			d := x.lastActivityAt - x.startedAt
			if longest == nil || d > longestD {
				longestD = d
				longest = map[string]any{"id": x.id, "harness": jsx.StrOrNull(x.harness), "project": jsx.PtrOrNull(x.project), "durationMs": d}
			}
		}
		if x.parentID != "" && s.sessions.Has(x.parentID) && !futureSession(x) {
			root := x
			for i := 0; i < 64 && root.parentID != "" && s.sessions.Has(root.parentID); i++ {
				root, _ = s.sessions.Get(root.parentID)
			}
			if root != x {
				n, _ := treeCount.Get(root.id)
				treeCount.Set(root.id, n+1)
			}
		}
	}
	var most map[string]any
	mostN := 0.0
	for id, count := range treeCount.All() {
		if most == nil || count > mostN {
			r, _ := s.sessions.Get(id)
			mostN = count
			most = map[string]any{"id": id, "count": count, "harness": jsx.StrOrNull(r.harness), "project": jsx.PtrOrNull(r.project)}
		}
	}
	var biggest, bestCache map[string]any
	var bigTok, bestRate, bestPrompt float64
	for _, c := range s.calls.All() {
		if future(c.ts) {
			continue
		}
		total := c.in + c.out + c.cacheRead + c.cacheWrite
		if total > 0 && (biggest == nil || total > bigTok) {
			bigTok = total
			var api any
			if c.hasAPIEq {
				api = jsx.RoundTo(c.api, 1e9)
			}
			biggest = map[string]any{"key": c.key, "tokens": total, "apiEquivalentUsd": api, "model": c.model, "provider": c.provider, "harness": c.harness, "project": c.project, "ts": c.ts}
		}
		prompt := c.in + c.cacheRead + c.cacheWrite
		if prompt > 0 && c.cacheRead > 0 {
			rate := c.cacheRead / prompt
			if bestCache == nil || rate > bestRate || (rate == bestRate && prompt > bestPrompt) {
				bestRate, bestPrompt = rate, prompt
				bestCache = map[string]any{"rate": rate, "key": c.key, "model": c.model, "harness": c.harness, "project": c.project, "ts": c.ts, "promptTokens": prompt}
			}
		}
	}
	s.der = &derived{version: s.version, today: today, peak: peak, longest: longest, most: most, biggest: biggest, bestCache: bestCache}
	return s.der
}

// best merges one record best-ever: metric picks the comparable number; live wins ties.
func best(live map[string]any, old any, metric string) any {
	om, ok := old.(map[string]any)
	if !ok || om == nil {
		return jsx.MapOrNull(live)
	}
	ov, ok := jsx.Finite(om[metric])
	if !ok {
		return jsx.MapOrNull(live)
	}
	if live == nil {
		return om
	}
	lv, _ := jsx.Finite(live[metric])
	if ov > lv {
		return om
	}
	return live
}

// Compute is the stats payload (see the package doc). The result depends on `at` only through its local day
// and is memoized per (version, day): the same map is returned while nothing changed (compare with Same).
// at NaN = now.
func (s *Stats) Compute(at float64) map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.compute(s.at(at))
}

func (s *Stats) compute(at float64) map[string]any {
	today := s.dayOf(at)
	if s.memo.ok && s.memo.version == s.version && s.memo.today == today {
		return s.memo.value
	}
	v := s.computeFresh(today)
	s.memo.ok, s.memo.version, s.memo.today, s.memo.value = true, s.version, today, v
	return v
}

func (s *Stats) computeFresh(today int64) map[string]any {
	eff := s.effective()
	ft := float64(today)
	windows := map[string]any{}
	byWindow := map[string]any{}
	for _, sp := range []struct {
		name string
		n    int64
	}{{"today", 1}, {"d7", 7}, {"d30", 30}} {
		minDay := float64(today - sp.n + 1)
		a := &agg{}
		for _, b := range eff.buckets {
			if float64(b.day) >= minDay && float64(b.day) <= ft {
				a.add(b)
			}
		}
		var roots, agents float64
		for _, c := range eff.counts.All() {
			if float64(c.day) < minDay || float64(c.day) > ft {
				continue
			}
			roots += c.roots
			agents += c.agents
		}
		o := a.finish(map[string]any{})
		o["sessions"], o["agents"] = roots, agents
		windows[sp.name] = o
		byWindow[sp.name] = s.breakdown(eff, minDay, ft)
	}
	allRoots, allAgents := eff.undRoots, eff.undAgents
	for _, c := range eff.counts.All() {
		if int64(c.day) <= today {
			allRoots += c.roots
			allAgents += c.agents
		}
	}
	var heat [7][24]float64
	var hourTotals [24]float64
	dayTokens := &ordmap.Map[int32, float64]{}
	activeDays := map[int64]struct{}{}
	for _, b := range eff.buckets {
		if int64(b.day) > today {
			continue // a future stamp (skewed clock) is outside every window: no record either
		}
		tok := b.tok()
		heat[weekdayOf(int64(b.day))][b.hour] += tok
		hourTotals[b.hour] += tok
		v, _ := dayTokens.Get(b.day)
		dayTokens.Set(b.day, v+tok)
		activeDays[int64(b.day)] = struct{}{}
	}
	dataDays := map[int64]struct{}{}
	for d := range activeDays {
		dataDays[d] = struct{}{}
	}
	for _, c := range eff.counts.All() {
		if int64(c.day) <= today && (c.agents > 0 || c.calls > 0) {
			dataDays[int64(c.day)] = struct{}{}
		}
	}
	var busiest any
	bestH := 0.0
	for h, v := range hourTotals {
		if v > bestH {
			bestH = v
			busiest = float64(h)
		}
	}
	var nightOwl any
	bestN := 0.0
	for h := 0; h < 6; h++ {
		if hourTotals[h] > bestN {
			bestN = hourTotals[h]
			nightOwl = float64(h)
		}
	}
	var mostDay map[string]any
	mostDayTok := 0.0
	for d, t := range dayTokens.All() {
		if t > 0 && (mostDay == nil || t > mostDayTok) {
			mostDayTok = t
			mostDay = map[string]any{"day": dayLabel(int64(d)), "tokens": t}
		}
	}
	sorted := make([]int64, 0, len(activeDays))
	for d := range activeDays {
		sorted = append(sorted, d)
	}
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })
	bestRun, run := 0, 0
	for i := range sorted {
		if i > 0 && sorted[i] == sorted[i-1]+1 {
			run++
		} else {
			run = 1
		}
		if run > bestRun {
			bestRun = run
		}
	}
	current := 0
	d := today - 1
	if _, ok := activeDays[today]; ok {
		d = today
	}
	for {
		if _, ok := activeDays[d]; !ok {
			break
		}
		current++
		d--
	}
	dv := s.derived(today)
	ar := s.archiveRecords
	streakBest := float64(bestRun)
	if sb, ok := jsx.Finite(ar["streakBest"]); ok {
		streakBest = math.Max(streakBest, sb)
	}
	heatmap := make([]any, 7)
	for i := range heat {
		row := make([]any, 24)
		for h := range row {
			row[h] = heat[i][h]
		}
		heatmap[i] = row
	}
	var firstDay any
	if len(dataDays) > 0 {
		first := int64(math.MaxInt64)
		for d := range dataDays {
			first = min(first, d)
		}
		firstDay = dayLabel(first)
	}
	return map[string]any{
		"windows":     windows,
		"by":          s.breakdown(eff, math.Inf(-1), ft),
		"byWindow":    byWindow,
		"counts":      map[string]any{"sessions": allRoots, "agents": allAgents},
		"heatmap":     heatmap,
		"busiestHour": busiest,
		"streak":      map[string]any{"current": float64(current), "best": streakBest},
		"records": map[string]any{
			"longestSession": best(dv.longest, ar["longestSession"], "durationMs"),
			"biggestCall":    best(dv.biggest, ar["biggestCall"], "tokens"),
			"mostSubagents":  best(dv.most, ar["mostSubagents"], "count"),
			"mostTokensDay":  best(mostDay, ar["mostTokensDay"], "tokens"),
			"peakParallel":   best(dv.peak, ar["peakParallel"], "count"),
			"bestCacheHit":   best(dv.bestCache, ar["bestCacheHit"], "rate"),
			"nightOwlHour":   nightOwl,
		},
		"history": map[string]any{"firstDay": firstDay, "days": float64(len(dataDays))},
	}
}

// ---------------------------------------------------------------- compare / provider health

var windowDays = map[string]int64{"today": 1, "d7": 7, "d30": 30}

func (s *Stats) windowCells(window string, at float64) []*mcell {
	n, ok := windowDays[window]
	if !ok {
		n = 7
	}
	today := s.dayOf(at)
	minDay := today - n + 1
	var out []*mcell
	for _, c := range s.effective().models {
		if int64(c.day) >= minDay && int64(c.day) <= today {
			out = append(out, c)
		}
	}
	return out
}

type msum struct {
	calls, errors, in, out, cacheRead, cacheWrite, api, billed, cacheSaved float64
	pricedCalls, apiPricedCalls, measured, estimated                       float64
	byKind, byStatus                                                       map[string]float64
	lastErrorTs                                                            float64
	lastErrorText                                                          string
}

func newSum() *msum { return &msum{byKind: map[string]float64{}, byStatus: map[string]float64{}} }

func (a *msum) add(c *mcell) {
	a.calls += c.calls
	a.errors += c.errors
	a.in += c.in
	a.out += c.out
	a.cacheRead += c.cacheRead
	a.cacheWrite += c.cacheWrite
	a.api += c.api
	a.billed += c.billed
	a.cacheSaved += c.cacheSaved
	a.pricedCalls += c.pricedCalls
	a.apiPricedCalls += c.apiPricedCalls
	a.measured += c.measuredCalls
	a.estimated += c.estimatedCalls
	for k, v := range c.byKind {
		a.byKind[k] += v
	}
	for k, v := range c.byStatus {
		a.byStatus[k] += v
	}
	if c.lastErrorTs > a.lastErrorTs {
		a.lastErrorTs = c.lastErrorTs
		a.lastErrorText = c.lastErrorText
	}
}

func rate(e, c float64) any {
	if c > 0 {
		return e / c
	}
	return nil
}

func numMap(m map[string]float64) map[string]any {
	o := make(map[string]any, len(m))
	for k, v := range m {
		o[k] = v
	}
	return o
}

func histInto(dst *perf.Hist, src perf.Hist) {
	if *dst == nil {
		*dst = perf.Hist{}
	}
	for k, v := range src {
		(*dst)[k] += v
	}
}

func quant(h perf.Hist, kind string, p float64) any {
	v := perf.HistQuantile(h, kind, p)
	if v == nil {
		return nil
	}
	return jsx.RoundTo(*v, 100)
}

func basisLabel(hasM, hasE bool) any {
	switch {
	case hasM && hasE:
		return "mixed"
	case hasM:
		return "measured"
	case hasE:
		return "estimated"
	}
	return nil
}

// Compare returns model comparison rows for a window ('today'|'d7'|'d30'; anything else = d7), one per
// provider+model with all harnesses merged, sorted by calls desc then name. at NaN = now.
func (s *Stats) Compare(window string, at float64) []any {
	s.mu.Lock()
	defer s.mu.Unlock()
	type group struct {
		provider, model string
		harnesses       map[string]struct{}
		sum             *msum
		hM, hE, hT      perf.Hist
	}
	groups := &ordmap.Map[[2]string, *group]{}
	for _, c := range s.windowCells(window, s.at(at)) {
		k := [2]string{c.provider, c.model}
		g, ok := groups.Get(k)
		if !ok {
			g = &group{provider: c.provider, model: c.model, harnesses: map[string]struct{}{}, sum: newSum(), hM: perf.Hist{}, hE: perf.Hist{}, hT: perf.Hist{}}
			groups.Set(k, g)
		}
		g.harnesses[c.harness] = struct{}{}
		g.sum.add(c)
		histInto(&g.hM, c.hM)
		histInto(&g.hE, c.hE)
		histInto(&g.hT, c.hT)
	}
	type row struct {
		calls float64
		name  string
		v     map[string]any
	}
	rows := make([]row, 0, groups.Len())
	for _, g := range groups.All() {
		a := g.sum
		hasM, hasE := a.measured > 0, a.estimated > 0
		h := g.hE
		if hasM && hasE {
			h = perf.HistMerge(g.hM, g.hE)
		} else if hasM {
			h = g.hM
		}
		hs := make([]string, 0, len(g.harnesses))
		for k := range g.harnesses {
			hs = append(hs, k)
		}
		sort.Slice(hs, func(i, j int) bool { return jsx.Less(hs[i], hs[j]) })
		harr := make([]any, len(hs))
		for i, x := range hs {
			harr[i] = x
		}
		var cacheSaved, api any
		if a.pricedCalls > 0 {
			cacheSaved = jsx.RoundTo(a.cacheSaved, 1e9)
		}
		if a.apiPricedCalls > 0 {
			api = jsx.RoundTo(a.api, 1e9)
		}
		var lastErr any
		if a.lastErrorTs != 0 {
			lastErr = a.lastErrorTs
		}
		v := map[string]any{
			"provider":         g.provider,
			"model":            g.model,
			"harnesses":        harr,
			"calls":            a.calls,
			"errors":           a.errors,
			"errorRate":        rate(a.errors, a.calls),
			"tpsP50":           quant(h, "tps", 0.5),
			"tpsP90":           quant(h, "tps", 0.9),
			"speedBasis":       basisLabel(hasM, hasE),
			"ttftP50":          quant(g.hT, "ttft", 0.5),
			"cacheRatio":       jsx.PtrOrNull(perf.CacheRatio(a.in, a.cacheRead, a.cacheWrite)),
			"cacheSavedUsd":    cacheSaved,
			"tokens":           tokView(a.in, a.out, a.cacheRead, a.cacheWrite),
			"apiEquivalentUsd": api,
			"partial":          a.apiPricedCalls > 0 && a.apiPricedCalls < a.calls,
			"billedUsd":        jsx.RoundTo(a.billed, 1e9),
			"lastErrorAt":      lastErr,
		}
		rows = append(rows, row{a.calls, g.provider + g.model, v})
	}
	sort.SliceStable(rows, func(i, j int) bool {
		if rows[i].calls != rows[j].calls {
			return rows[j].calls < rows[i].calls
		}
		return jsx.Less(rows[i].name, rows[j].name)
	})
	out := make([]any, len(rows))
	for i, r := range rows {
		out[i] = r.v
	}
	return out
}

// ProviderHealth returns per-provider error health over a window, sorted by errors, calls, provider. at NaN = now.
func (s *Stats) ProviderHealth(window string, at float64) []any {
	s.mu.Lock()
	defer s.mu.Unlock()
	groups := &ordmap.Map[string, *msum]{}
	for _, c := range s.windowCells(window, s.at(at)) {
		a, ok := groups.Get(c.provider)
		if !ok {
			a = newSum()
			groups.Set(c.provider, a)
		}
		a.add(c)
	}
	type row struct {
		p string
		a *msum
	}
	rows := make([]row, 0, groups.Len())
	for p, a := range groups.All() {
		rows = append(rows, row{p, a})
	}
	sort.SliceStable(rows, func(i, j int) bool {
		x, y := rows[i].a, rows[j].a
		if x.errors != y.errors {
			return y.errors < x.errors
		}
		if x.calls != y.calls {
			return y.calls < x.calls
		}
		return jsx.Less(rows[i].p, rows[j].p)
	})
	out := make([]any, len(rows))
	for i, r := range rows {
		a := r.a
		var lastErr, lastText any
		if a.lastErrorTs != 0 {
			lastErr = a.lastErrorTs
		}
		if a.lastErrorText != "" {
			lastText = a.lastErrorText
		}
		out[i] = map[string]any{
			"provider": r.p, "calls": a.calls, "errors": a.errors, "errorRate": rate(a.errors, a.calls),
			"lastErrorAt": lastErr, "byStatus": numMap(a.byStatus), "byKind": numMap(a.byKind), "lastErrorText": lastText,
		}
	}
	return out
}

// ---------------------------------------------------------------- projects

var rangeDays = map[string]int64{"today": 1, "7d": 7, "30d": 30}

// Projects returns per repo and branch usage for a range ('today' | '7d' | '30d' | anything else = all time).
// at NaN = now.
func (s *Stats) Projects(rng string, at float64) []any {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.settleProjects()
	eff := s.effective()
	today := s.dayOf(s.at(at))
	minDay := math.Inf(-1)
	if n, ok := rangeDays[rng]; ok {
		minDay = float64(today - n + 1)
	}
	type acc struct {
		label                                                  string
		tokens, api, priced, unpriced, sessN, activeMs, lastTs float64
		sess                                                   map[string]struct{}
	}
	type repo struct {
		acc
		key    string
		nameTs float64
		br     *ordmap.Map[string, *acc]
	}
	repos := &ordmap.Map[string, *repo]{}
	for _, c := range eff.projects {
		if float64(c.day) < minDay || int64(c.day) > today {
			continue
		}
		r, ok := repos.Get(c.pk)
		if !ok {
			r = &repo{acc: acc{label: c.name, sess: map[string]struct{}{}}, key: c.pk, nameTs: -1, br: &ordmap.Map[string, *acc]{}}
			repos.Set(c.pk, r)
		}
		b, ok := r.br.Get(c.branch)
		if !ok {
			b = &acc{label: c.branch, sess: map[string]struct{}{}}
			r.br.Set(c.branch, b)
		}
		for _, a := range []*acc{&r.acc, b} {
			a.tokens += c.tokens
			a.api += c.api
			a.priced += c.priced
			a.unpriced += c.unpriced
			a.activeMs += c.activeMs
			if c.lastTs > a.lastTs {
				a.lastTs = c.lastTs
			}
			if c.sc != nil {
				for id := range c.sc {
					a.sess[id] = struct{}{}
				}
			} else {
				a.sessN += c.sessN
			}
		}
		if c.lastTs > r.nameTs && c.name != "" {
			r.label = c.name
			r.nameTs = c.lastTs
		}
	}
	type row struct {
		usd    any
		tokens float64
		label  string
		v      map[string]any
	}
	mk := func(a *acc, o map[string]any) row {
		var usd any
		if a.priced > 0 {
			usd = jsx.RoundTo(a.api, 1e9)
		}
		var last any
		if a.lastTs != 0 {
			last = a.lastTs
		}
		o["usd"] = usd
		o["partial"] = a.priced > 0 && a.unpriced > 0
		o["tokens"] = a.tokens
		o["sessions"] = float64(len(a.sess)) + a.sessN
		o["activeMs"] = jsx.Round(a.activeMs)
		o["lastTs"] = last
		return row{usd, a.tokens, a.label, o}
	}
	sortRows := func(rows []row) []any {
		sort.SliceStable(rows, func(i, j int) bool {
			x, y := rows[i], rows[j]
			if d := usdOr(y.usd) - usdOr(x.usd); d != 0 {
				return d < 0
			}
			if x.tokens != y.tokens {
				return y.tokens < x.tokens
			}
			return localeCompare(x.label, y.label) < 0
		})
		out := make([]any, len(rows))
		for i, r := range rows {
			out[i] = r.v
		}
		return out
	}
	var rows []row
	for _, r := range repos.All() {
		var brs []row
		for _, b := range r.br.All() {
			brs = append(brs, mk(b, map[string]any{"branch": b.label}))
		}
		rw := mk(&r.acc, map[string]any{"key": r.key, "name": r.label})
		rw.v["branches"] = sortRows(brs)
		rows = append(rows, rw)
	}
	return sortRows(rows)
}

// ---------------------------------------------------------------- daily

// Daily is the per-day trends feed for the last `days` local days (nil/""/junk = 30, clamped 1..90).
// at NaN = now.
func (s *Stats) Daily(days any, at float64) map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := clampDays(days, 30)
	ref := at
	if !jsx.IsFinite(ref) {
		ref = s.now()
	}
	if !jsx.IsFinite(ref) {
		ref = jsx.NowMs()
	}
	today := s.dayOf(ref)
	minDay := today - int64(n) + 1
	type mrow struct {
		model                      string
		tokens, api, priced, calls float64
	}
	type drow struct {
		calls, errors, modelCalls               float64
		in, out, cacheRead, cacheWrite          float64
		api, billed, pricedCalls, unpricedCalls float64
		cacheSaved, cacheSavedPriced            float64
		hM, hE                                  perf.Hist
		measuredCalls, estimatedCalls           float64
		models                                  *ordmap.Map[string, *mrow]
	}
	rowsByDay := make([]*drow, n)
	for i := range rowsByDay {
		rowsByDay[i] = &drow{hM: perf.Hist{}, hE: perf.Hist{}, models: &ordmap.Map[string, *mrow]{}}
	}
	rowOf := func(day int32) *drow {
		i := int64(day) - minDay
		if i < 0 || i >= int64(n) {
			return nil
		}
		return rowsByDay[i]
	}
	eff := s.effective()
	for _, b := range eff.buckets {
		r := rowOf(b.day)
		if r == nil {
			continue
		}
		calls := pos(b.calls)
		priced := calls
		if b.hasPriced {
			priced = math.Min(calls, pos(b.priced))
		}
		bIn, bOut, bCR, bCW := pos(b.in), pos(b.out), pos(b.cacheRead), pos(b.cacheWrite)
		bAPI := pos(b.api)
		total := bIn + bOut + bCR + bCW
		r.calls += calls
		r.pricedCalls += priced
		r.unpricedCalls += calls - priced
		r.in += bIn
		r.out += bOut
		r.cacheRead += bCR
		r.cacheWrite += bCW
		r.api += bAPI
		r.billed += pos(b.billed)
		name := jsx.Head(b.model, 120)
		if name == "" {
			name = "unknown"
		}
		m, ok := r.models.Get(name)
		if !ok {
			m = &mrow{model: name}
			r.models.Set(name, m)
		}
		m.tokens += total
		m.calls += calls
		m.api += bAPI
		m.priced += priced
	}
	for _, c := range eff.models {
		r := rowOf(c.day)
		if r == nil {
			continue
		}
		r.errors += pos(c.errors)
		r.modelCalls += pos(c.calls)
		if pos(c.pricedCalls) > 0 {
			r.cacheSavedPriced += pos(c.pricedCalls)
			if jsx.IsFinite(c.cacheSaved) {
				r.cacheSaved += c.cacheSaved
			}
		}
		r.measuredCalls += pos(c.measuredCalls)
		r.estimatedCalls += pos(c.estimatedCalls)
		histInto(&r.hM, c.hM)
		histInto(&r.hE, c.hE)
	}
	rows := make([]any, 0, n)
	for i, r := range rowsByDay {
		hasM, hasE := r.measuredCalls > 0, r.estimatedCalls > 0
		var h perf.Hist
		switch {
		case hasM && hasE:
			h = perf.HistMerge(r.hM, r.hE)
		case hasM:
			h = r.hM
		case hasE:
			h = r.hE
		}
		var speed any
		if h != nil {
			if q := perf.HistQuantile(h, "tps", 0.5); q != nil {
				speed = jsx.RoundTo(*q, 100)
			}
		}
		ms := make([]*mrow, 0, r.models.Len())
		for _, m := range r.models.All() {
			ms = append(ms, m)
		}
		sort.SliceStable(ms, func(i, j int) bool {
			if ms[i].tokens != ms[j].tokens {
				return ms[j].tokens < ms[i].tokens
			}
			return jsx.Less(ms[i].model, ms[j].model)
		})
		if len(ms) > 8 {
			ms = ms[:8]
		}
		models := make([]any, len(ms))
		for k, m := range ms {
			var api any
			if m.priced > 0 {
				api = jsx.RoundTo(m.api, 1e9)
			}
			models[k] = map[string]any{"model": m.model, "tokens": m.tokens, "apiEquivalentUsd": api, "calls": m.calls}
		}
		tokens := tokView(r.in, r.out, r.cacheRead, r.cacheWrite)
		var errRate, api, cs any
		if r.modelCalls > 0 {
			errRate = r.errors / r.modelCalls
		}
		if r.pricedCalls > 0 {
			api = jsx.RoundTo(r.api, 1e9)
		}
		if r.cacheSavedPriced > 0 {
			cs = jsx.RoundTo(r.cacheSaved, 1e9)
		}
		rows = append(rows, map[string]any{
			"day":              dayLabel(minDay + int64(i)),
			"calls":            r.calls,
			"errors":           r.errors,
			"errorRate":        errRate,
			"tokens":           tokens,
			"apiEquivalentUsd": api,
			"billedUsd":        jsx.RoundTo(r.billed, 1e9),
			"pricedCalls":      r.pricedCalls,
			"unpricedCalls":    r.unpricedCalls,
			"partial":          r.pricedCalls > 0 && r.unpricedCalls > 0,
			"cacheHit":         jsx.PtrOrNull(perf.CacheRatio(r.in, r.cacheRead, r.cacheWrite)),
			"cacheSavedUsd":    cs,
			"speedTps":         speed,
			"speedBasis":       basisLabel(hasM, hasE),
			"models":           models,
		})
	}
	return map[string]any{"days": float64(n), "tz": s.tz, "from": dayLabel(minDay), "rows": rows}
}

// ---------------------------------------------------------------- activity

// Activity is the hour-of-day heat map feed for the last `days` local days (nil/""/junk = 28, clamped 1..90).
// at NaN = now.
func (s *Stats) Activity(days any, at float64) map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := clampDays(days, 28)
	eff := s.effective()
	today := s.dayOf(s.at(at))
	minDay := today - int64(n) + 1
	var inRange []*bucket
	for _, b := range eff.buckets {
		if int64(b.day) >= minDay && int64(b.day) <= today {
			inRange = append(inRange, b)
		}
	}
	top := func(of func(*bucket) string) ([]any, func(string) int) {
		t := &ordmap.Map[string, float64]{}
		for _, b := range inRange {
			v, _ := t.Get(of(b))
			t.Set(of(b), v+b.tok())
		}
		type e struct {
			name string
			tok  float64
		}
		var sorted []e
		for k, v := range t.All() {
			if k != "other" {
				sorted = append(sorted, e{k, v})
			}
		}
		sort.SliceStable(sorted, func(i, j int) bool {
			if sorted[i].tok != sorted[j].tok {
				return sorted[j].tok < sorted[i].tok
			}
			return jsx.Less(sorted[i].name, sorted[j].name)
		})
		if len(sorted) > activityTop {
			sorted = sorted[:activityTop]
		}
		idx := map[string]int{}
		list := make([]any, 0, len(sorted)+1)
		for i, x := range sorted {
			idx[x.name] = i
			list = append(list, x.name)
		}
		other := -1
		if t.Len() > len(sorted) {
			other = len(list)
			list = append(list, "other")
		}
		return list, func(nm string) int {
			if i, ok := idx[nm]; ok {
				return i
			}
			return other
		}
	}
	pList, pOf := top(func(b *bucket) string { return b.project })
	mList, mOf := top(func(b *bucket) string { return b.model })
	type k4 struct {
		day    int64
		hour   int8
		pi, mi int
	}
	agg := map[k4]*[7]float64{}
	for _, b := range inRange {
		pi, mi := pOf(b.project), mOf(b.model)
		k := k4{int64(b.day), b.hour, pi, mi}
		a, ok := agg[k]
		if !ok {
			a = &[7]float64{float64(int64(b.day) - minDay), float64(b.hour), float64(pi), float64(mi)}
			agg[k] = a
		}
		a[4] += b.tok()
		if jsx.IsFinite(b.api) {
			a[5] += b.api
		}
		a[6] += b.calls
	}
	list := make([]*[7]float64, 0, len(agg))
	for _, a := range agg {
		list = append(list, a)
	}
	sort.Slice(list, func(i, j int) bool {
		for c := 0; c < 4; c++ {
			if list[i][c] != list[j][c] {
				return list[i][c] < list[j][c]
			}
		}
		return false
	})
	rows := make([]any, len(list))
	for i, a := range list {
		rows[i] = []any{a[0], a[1], a[2], a[3], a[4], jsx.RoundTo(a[5], 1e9), a[6]}
	}
	return map[string]any{"days": float64(n), "from": dayLabel(minDay), "tz": s.tz, "projects": pList, "models": mList, "rows": rows}
}
