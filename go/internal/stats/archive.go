package stats

import (
	"encoding/json"
	"math"
	"sort"
	"strconv"
	"strings"

	"kulis/internal/calendar"
	"kulis/internal/jsx"
	"kulis/internal/ordmap"
	"kulis/internal/perf"
)

var recordKeys = []string{"longestSession", "biggestCall", "mostSubagents", "mostTokensDay", "peakParallel", "bestCacheHit"}

const bucketFields = 11

// LoadArchive replaces the archive (the `stats` section of history.json). archive is untrusted: a decoded JSON
// tree (map[string]any / []any / float64 ...), or the raw JSON bytes ([]byte / json.RawMessage), which keeps the
// file's property order exactly like JSON.parse (only tie-breaks and the cap on hostile oversized days depend on
// it). Every number is sanitised, malformed cells are skipped, it never panics.
func (s *Stats) LoadArchive(archive any) {
	switch raw := archive.(type) {
	case []byte:
		archive, _ = decodeOrdered(raw)
	case json.RawMessage:
		archive, _ = decodeOrdered(raw)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	next := &ordmap.Map[akey, *archCell]{}
	func() {
		defer func() { _ = recover() }() // a corrupt archive degrades to what was read so far, like a try/catch
		data := archive
		days := get(data, "days")
		if !isObject(days) {
			days = nil
		}
		str := func(v any) string {
			if x, ok := v.(string); ok && jsx.Len(x) <= 200 {
				return s.in(x)
			}
			return "unknown"
		}
		for _, de := range entries(days) {
			day, ok := calendar.ParseLabel(de.k)
			if !ok || !isObject(de.v) {
				continue
			}
			for _, he := range entries(de.v) {
				harness, c := he.k, he.v
				if !isObject(c) || jsx.Len(harness) > 64 {
					continue
				}
				harness = s.in(harness)
				var bs []*bucket
				bp, hasBp := get(c, "bp").([]any)
				rowsAny, _ := get(c, "buckets").([]any)
				for ri, rowV := range rowsAny {
					row, ok := rowV.([]any)
					if !ok || (len(row) != bucketFields && len(row) != bucketFields+1) {
						continue
					}
					var pr any
					hasPr := false
					if len(row) > bucketFields {
						pr, hasPr = row[11], true
					} else if hasBp && ri < len(bp) {
						pr, hasPr = bp[ri], true
					}
					h, ok := jsx.Finite(row[0])
					if !ok || h != math.Trunc(h) || h < 0 || h >= 24 {
						continue
					}
					b := &bucket{day: int32(day), hour: int8(h), harness: harness, provider: str(row[1]), model: str(row[2]), project: str(row[3]),
						in: fin(row[4]), out: fin(row[5]), cacheRead: fin(row[6]), cacheWrite: fin(row[7]), api: fin(row[8]), billed: fin(row[9]), calls: fin(row[10])}
					if hasPr {
						b.hasPriced = true
						b.priced = math.Min(fin(pr), b.calls)
					}
					bs = append(bs, b)
				}
				next.Set(akey{int32(day), harness}, &archCell{day: int32(day), harness: harness, calls: fin(get(c, "calls")), tokens: fin(get(c, "tokens")), roots: fin(get(c, "roots")), agents: fin(get(c, "agents")), buckets: bs})
			}
		}
		s.loadModelCells(get(data, "models"), next)
		s.loadProjectCells(get(data, "projects"), next)
		if atz, ok := jsx.Finite(get(data, "tz")); ok {
			s.shiftArchive(next, atz, get(data, "tzAt"))
		}
		recs := get(data, "records")
		if !isObject(recs) {
			recs = nil
		}
		s.archiveRecords = map[string]any{}
		for _, k := range recordKeys {
			if v := get(recs, k); isObject(v) && !isArray(v) {
				s.archiveRecords[k] = plain(v)
			}
		}
		if sb, ok := jsx.Finite(get(recs, "streakBest")); ok {
			s.archiveRecords["streakBest"] = sb
		}
	}()
	s.archive = next
	s.version++
}

func counts(o any) map[string]float64 {
	r := map[string]float64{}
	if isObject(o) && !isArray(o) {
		for _, e := range entries(o) {
			if v, ok := jsx.Finite(e.v); ok && v > 0 && jsx.Len(e.k) <= 40 {
				r[e.k] = v
			}
		}
	}
	return r
}

func histOf(v any) perf.Hist {
	if o, ok := v.(*jobj); ok {
		v = plain(o)
	}
	if h, ok := perf.HistFromJSON(v); ok {
		return h
	}
	return perf.Hist{}
}

// loadModelCells: untrusted input; malformed cells are skipped, a corrupt `models` means "no model archive".
func (s *Stats) loadModelCells(models any, target *ordmap.Map[akey, *archCell]) {
	defer func() { _ = recover() }()
	if !isObject(models) || isArray(models) {
		return
	}
	for _, de := range entries(models) {
		day, ok := calendar.ParseLabel(de.k)
		if !ok || !isObject(de.v) {
			continue
		}
		n := 0
		for _, ce := range entries(de.v) {
			c := ce.v
			if !isObject(c) {
				continue
			}
			n++
			if n > modelCellsPerDay {
				continue
			}
			parts := strings.Split(ce.k, "|")
			if len(parts) < 3 {
				continue
			}
			harness, provider, model := parts[0], parts[1], strings.Join(parts[2:], "|")
			holder, ok := target.Get(akey{int32(day), harness})
			if !ok || jsx.Len(harness) > 64 || jsx.Len(provider) > 200 || jsx.Len(model) > 200 {
				continue
			}
			var text string
			if le, ok := get(c, "le").(string); ok {
				text = perf.SanitizeError(le, nil)
			}
			apiPriced := 0.0
			if v, has := prop(c, "ap"); has {
				apiPriced = fin(v)
			} else if fin(get(c, "a")) > 0 || fin(get(c, "pc")) > 0 {
				apiPriced = fin(get(c, "n")) // older archives have no `ap`: infer priced from a positive amount
			}
			holder.models = append(holder.models, &mcell{
				day: int32(day), harness: holder.harness, provider: s.in(provider), model: s.in(model),
				calls: fin(get(c, "n")), errors: fin(get(c, "e")), byKind: counts(get(c, "k")), byStatus: counts(get(c, "s")),
				lastErrorTs: fin(get(c, "lt")), lastErrorText: text,
				in: fin(get(c, "i")), out: fin(get(c, "o")), cacheRead: fin(get(c, "cr")), cacheWrite: fin(get(c, "cw")),
				api: fin(get(c, "a")), billed: fin(get(c, "b")), cacheSaved: fin(get(c, "cs")), pricedCalls: fin(get(c, "pc")),
				apiPricedCalls: apiPriced, measuredCalls: fin(get(c, "mc")), estimatedCalls: fin(get(c, "ec")),
				hM: histOf(get(c, "hm")), hE: histOf(get(c, "he")), hT: histOf(get(c, "ht")), hP: perf.Hist{},
			})
		}
	}
}

// loadProjectCells: untrusted input; malformed cells are skipped, a corrupt `projects` means "no project archive".
func (s *Stats) loadProjectCells(projects any, target *ordmap.Map[akey, *archCell]) {
	defer func() { _ = recover() }()
	if !isObject(projects) || isArray(projects) {
		return
	}
	txt := func(v any, d string) string {
		if x, ok := v.(string); ok && x != "" && jsx.Len(x) <= 200 {
			return s.in(x)
		}
		return d
	}
	for _, de := range entries(projects) {
		day, ok := calendar.ParseLabel(de.k)
		if !ok || !isObject(de.v) {
			continue
		}
		n := 0
		for _, ce := range entries(de.v) {
			c := ce.v
			if !isObject(c) {
				continue
			}
			n++
			if n > projectCellsPerDay {
				continue
			}
			harness := strings.SplitN(ce.k, "|", 2)[0]
			holder, ok := target.Get(akey{int32(day), harness})
			pk := txt(get(c, "pk"), "")
			if !ok || pk == "" || jsx.Len(harness) > 64 {
				continue
			}
			holder.projects = append(holder.projects, &pcell{
				day: int32(day), harness: holder.harness, pk: pk, name: txt(get(c, "nm"), pk), branch: txt(get(c, "br"), "(unknown)"),
				tokens: fin(get(c, "t")), api: fin(get(c, "u")), priced: fin(get(c, "pc")), unpriced: fin(get(c, "uc")),
				calls: fin(get(c, "pc")) + fin(get(c, "uc")), activeMs: fin(get(c, "a")), lastTs: fin(get(c, "lt")),
				sessN: math.Floor(fin(get(c, "s"))),
			})
		}
	}
}

// shiftArchive moves archive cells to the local day and hour their instant has now, in place. The labels of the file
// are local times of the zone it was written in, which had the offset `from` at the moment `at`: when the zone here had
// the same offset then, nothing moves, whatever daylight saving did since. A file without that moment comes from a
// version that labelled every instant at the one fixed offset `from`.
func (s *Stats) shiftArchive(m *ordmap.Map[akey, *archCell], from float64, at any) {
	ref, zoned := jsx.Finite(at)
	if (zoned || s.tz.IsFixed()) && s.tz.OffsetMin(ref) == from {
		return
	}
	// Cells move by whole local hours: the offset change rounded to the nearest hour, a tie toward no move.
	move := func(day int32, hour int8) (int32, int8) {
		wall := float64(day)*24 + float64(hour)
		then := ref
		if !zoned {
			then = float64(wall*calendar.HourMs) - float64(from*60000)
		}
		if d := (s.tz.OffsetMin(then) - from) / 60; d > 0 {
			wall += math.Ceil(d - 0.5)
		} else if d < 0 {
			wall -= math.Ceil(-d - 0.5)
		}
		moved := math.Floor(wall / 24)
		return int32(clampDay(moved)), int8(wall - float64(moved*24))
	}
	out := &ordmap.Map[akey, *archCell]{}
	cellAt := func(day int32, harness string) *archCell {
		k := akey{day, harness}
		c, ok := out.Get(k)
		if !ok {
			c = &archCell{day: day, harness: harness}
			out.Set(k, c)
		}
		return c
	}
	for _, e := range m.All() {
		noon, _ := move(e.day, 12)
		mid := cellAt(noon, e.harness) // day-level facts follow the midday
		mid.roots += e.roots
		mid.agents += e.agents
		for _, mc := range e.models {
			cp := *mc
			cp.day = mid.day
			mid.models = append(mid.models, &cp)
		}
		for _, pc := range e.projects {
			cp := *pc
			cp.day = mid.day
			mid.projects = append(mid.projects, &cp)
		}
		if len(e.buckets) == 0 {
			mid.calls += e.calls
			mid.tokens += e.tokens
			continue
		}
		for _, b := range e.buckets {
			day, hour := move(e.day, b.hour)
			c := cellAt(day, e.harness)
			cp := *b
			cp.day, cp.hour = day, hour
			c.buckets = append(c.buckets, &cp)
			c.calls += b.calls
			c.tokens += b.tok()
		}
	}
	*m = *out
}

func histJSON(h perf.Hist) map[string]any {
	o := make(map[string]any, len(h))
	for k, v := range h {
		o[strconv.Itoa(k)] = float64(v)
	}
	return o
}

// packCell is the compact persisted form of one model cell (no day/harness/provider/model: those are the keys).
func packCell(c *mcell) map[string]any {
	o := map[string]any{"n": c.calls, "i": c.in, "o": c.out, "cr": c.cacheRead, "cw": c.cacheWrite, "a": jsx.RoundTo(c.api, 1e9), "b": jsx.RoundTo(c.billed, 1e9)}
	if c.errors > 0 {
		o["e"] = c.errors
		o["k"] = numMap(c.byKind)
		o["s"] = numMap(c.byStatus)
		o["lt"] = c.lastErrorTs
		if t := perf.SanitizeError(c.lastErrorText, nil); t != "" {
			o["le"] = t
		}
	}
	if c.apiPricedCalls > 0 {
		o["ap"] = c.apiPricedCalls
	}
	if c.pricedCalls > 0 {
		o["cs"] = jsx.RoundTo(c.cacheSaved, 1e9)
		o["pc"] = c.pricedCalls
	}
	if c.measuredCalls > 0 {
		o["mc"] = c.measuredCalls
		if len(c.hM) > 0 {
			o["hm"] = histJSON(c.hM)
		}
	}
	if c.estimatedCalls > 0 {
		o["ec"] = c.estimatedCalls
		if len(c.hE) > 0 {
			o["he"] = histJSON(c.hE)
		}
	}
	if len(c.hT) > 0 {
		o["ht"] = histJSON(c.hT)
	}
	return o
}

type packedProject struct {
	pk, br, nm             string
	t, u, pc, uc, s, a, lt float64
}

func packProject(c *pcell) packedProject {
	sess := c.sessN
	if c.sc != nil {
		sess = float64(len(c.sc))
	}
	return packedProject{pk: c.pk, br: c.branch, nm: c.name, t: c.tokens, u: jsx.RoundTo(c.api, 1e9), pc: c.priced, uc: c.unpriced, s: sess, a: jsx.Round(c.activeMs), lt: c.lastTs}
}

func (p packedProject) json() map[string]any {
	return map[string]any{"pk": p.pk, "br": p.br, "nm": p.nm, "t": p.t, "u": p.u, "pc": p.pc, "uc": p.uc, "s": p.s, "a": p.a, "lt": p.lt}
}

func pcKeyString(c *pcell) string {
	return strconv.FormatInt(int64(c.day), 10) + "|" + c.harness + "|" + c.pk + "|" + c.branch
}

// packProjectDay: top cells kept, the rest folded into per-harness 'other' cells (<= 64 cells in all).
func packProjectDay(list []*pcell) map[string]any {
	keys := make(map[*pcell]string, len(list))
	for _, c := range list {
		keys[c] = pcKeyString(c)
	}
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].tokens != list[j].tokens {
			return list[j].tokens < list[i].tokens
		}
		return jsx.Less(keys[list[i]], keys[list[j]])
	})
	keep := min(len(list), projectCellsPerDay)
	others := func(k int) int {
		set := map[string]struct{}{}
		for _, c := range list[k:] {
			set[c.harness] = struct{}{}
		}
		return len(set)
	}
	for keep > 0 && keep+others(keep) > projectCellsPerDay {
		keep--
	}
	out := map[string]packedProject{}
	for _, c := range list[:keep] {
		out[c.harness+"|"+c.pk+"|"+c.branch] = packProject(c)
	}
	fold := &ordmap.Map[string, *packedProject]{}
	add := func(o *packedProject, p packedProject) {
		o.t += p.t
		o.u = jsx.RoundTo(o.u+p.u, 1e9)
		o.pc += p.pc
		o.uc += p.uc
		o.s += p.s
		o.a += p.a
		o.lt = math.Max(o.lt, p.lt)
	}
	for _, c := range list[keep:] {
		o, ok := fold.Get(c.harness)
		if !ok {
			o = &packedProject{pk: "other", br: "other", nm: "other"}
			fold.Set(c.harness, o)
		}
		add(o, packProject(c))
	}
	for h, o := range fold.All() {
		// A kept real project named 'other' on branch 'other' has the overflow's key: fold it in rather than lose it.
		k := h + "|other|other"
		if cur, ok := out[k]; ok {
			add(o, cur)
		}
		out[k] = *o
	}
	res := make(map[string]any, len(out))
	for k, p := range out {
		res[k] = p.json()
	}
	return res
}

// ExportArchive returns the merged (effective) cells and best-ever records in LoadArchive's format (the newest
// 1100 days). The clock alone never drops a loaded day: started with a clock that is behind, those days are "after
// today", with one that is far ahead they are all "too old", and the next save would lose them for good. So an archived
// day after today stays in the file (every view skips it), and the oldest day kept is counted from the newest archived
// day when that is before today. The value holds only JSON-native types (map[string]any, []any, float64, string, bool, nil).
// at NaN = now.
func (s *Stats) ExportArchive(at float64) map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	at = s.at(at)
	const maxDays = 1100
	s.settleProjects()
	eff := s.effective()
	today := s.dayOf(at)
	newest := today
	if s.archive.Len() > 0 {
		last := int64(math.MinInt64)
		for k := range s.archive.All() {
			last = max(last, int64(k.day))
		}
		newest = min(today, last)
	}
	inside := func(day int32, harness string) bool {
		return int64(day) > newest-maxDays && (int64(day) <= today || s.archive.Has(akey{day, harness}))
	}
	type cellOut struct {
		o        map[string]any
		rows     []any
		bp       []any
		bpNeeded bool
	}
	days := map[string]any{}
	cells := map[akey]*cellOut{}
	cellOf := func(day int32, harness string) *cellOut {
		k := akey{day, harness}
		if c, ok := cells[k]; ok {
			return c
		}
		label := calendar.Label(int64(day))
		hs, ok := days[label].(map[string]any)
		if !ok {
			hs = map[string]any{}
			days[label] = hs
		}
		c := &cellOut{o: map[string]any{"calls": 0.0, "tokens": 0.0, "roots": 0.0, "agents": 0.0}, rows: []any{}}
		hs[harness] = c.o
		cells[k] = c
		return c
	}
	for _, c := range eff.counts.All() {
		if !inside(c.day, c.harness) {
			continue
		}
		o := cellOf(c.day, c.harness)
		o.o["calls"], o.o["tokens"], o.o["roots"], o.o["agents"] = c.calls, c.tokens, c.roots, c.agents
	}
	for _, b := range eff.buckets {
		if !inside(b.day, b.harness) {
			continue
		}
		c := cellOf(b.day, b.harness)
		c.rows = append(c.rows, []any{float64(b.hour), b.provider, b.model, b.project, b.in, b.out, b.cacheRead, b.cacheWrite, jsx.RoundTo(b.api, 1e9), jsx.RoundTo(b.billed, 1e9), b.calls})
		pr := b.calls
		if b.hasPriced {
			pr = b.priced
		}
		c.bp = append(c.bp, pr)
		if pr != b.calls {
			c.bpNeeded = true
		}
	}
	for _, c := range cells {
		c.o["buckets"] = c.rows
		if c.bpNeeded {
			c.o["bp"] = c.bp
		}
	}
	models := map[string]any{}
	perDay := &ordmap.Map[int32, []*mcell]{}
	for _, c := range eff.models {
		if !inside(c.day, c.harness) {
			continue
		}
		l, _ := perDay.Get(c.day)
		perDay.Set(c.day, append(l, c))
	}
	for day, list := range perDay.All() {
		key := func(c *mcell) string {
			return strconv.FormatInt(int64(c.day), 10) + "|" + c.harness + "|" + c.provider + "|" + c.model
		}
		sort.SliceStable(list, func(i, j int) bool {
			if list[i].calls != list[j].calls {
				return list[j].calls < list[i].calls
			}
			return jsx.Less(key(list[i]), key(list[j]))
		})
		o := map[string]any{}
		for i, c := range list {
			if i >= modelCellsPerDay {
				break
			}
			o[c.harness+"|"+c.provider+"|"+c.model] = packCell(c)
		}
		models[calendar.Label(int64(day))] = o
	}
	projects := map[string]any{}
	pDay := &ordmap.Map[int32, []*pcell]{}
	for _, c := range eff.projects {
		if !inside(c.day, c.harness) {
			continue
		}
		l, _ := pDay.Get(c.day)
		pDay.Set(c.day, append(l, c))
	}
	for day, list := range pDay.All() {
		projects[calendar.Label(int64(day))] = packProjectDay(list)
	}
	r := s.compute(at)
	recs := r["records"].(map[string]any)
	records := map[string]any{}
	for _, k := range recordKeys {
		if v := recs[k]; v != nil {
			records[k] = v
		}
	}
	records["streakBest"] = r["streak"].(map[string]any)["best"]
	out := map[string]any{"days": days, "records": records, "models": models, "projects": projects, "tz": s.tz.OffsetMin(at)}
	if !s.tz.IsFixed() {
		// The moment `tz` was the offset (see shiftArchive): the start of the day, so that a save with nothing new
		// writes the same bytes and is skipped.
		start, _ := calendar.Bounds(at)
		out["tz"], out["tzAt"] = s.tz.OffsetMin(start), start
	}
	return out
}
