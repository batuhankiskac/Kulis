package stats

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

// Ports of the original JS tests stats, stats-daily, stats-models, stats-projects, heatmap (stats parts), history-models
// (stats parts) and the stats cases of the bughunt / open-findings suites.

const (
	tH = 3600000.0
	tD = 24 * tH
)

var tNOW = float64(time.Date(2025, 6, 15, 12, 0, 0, 0, time.UTC).UnixMilli()) // Sunday

func f(v float64) *float64 { return &v }
func ip(v int) *int        { return &v }
func sp(v string) *string  { return &v }

func mkAt(now float64, tz float64) *Stats {
	return New(Options{Now: func() float64 { return now }, TzOffsetMin: &tz})
}
func mk() *Stats { return mkAt(tNOW, 0) }

func at(daysAgo int, hour, min int) float64 {
	return float64(time.Date(2025, 6, 15-daysAgo, hour, min, 0, 0, time.UTC).UnixMilli())
}

func tok(in, out, cr, cw int64) event.Tokens {
	return event.Tokens{In: in, Out: out, CacheRead: cr, CacheWrite: cw}
}

var seq int

func nextKey(p string) string { seq++; return fmt.Sprintf("%s%d", p, seq) }

// base usage of the original stats tests
func usage(mod func(*Usage)) Usage {
	u := Usage{Key: nextKey("k"), Ts: tNOW - tH, Harness: "claude", Provider: "anthropic", Model: "m-a", Project: "proj-a", Tokens: tok(100, 50, 0, 0), ApiEquivalentUsd: f(1), BilledUsd: f(0)}
	if mod != nil {
		mod(&u)
	}
	return u
}

// rt is JSON.parse(JSON.stringify(v)).
func rt(t testing.TB, v any) any { return roundTrip(t, v) }

func js(t testing.TB, v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func m(v any) map[string]any { return v.(map[string]any) }
func a(v any) []any          { return v.([]any) }
func n(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	}
	panic(fmt.Sprintf("not a number: %#v", v))
}

func find(list any, field, name string) map[string]any {
	for _, e := range a(list) {
		if e.(map[string]any)[field] == name {
			return e.(map[string]any)
		}
	}
	return nil
}

func close9(t *testing.T, got any, want float64) {
	t.Helper()
	if g, ok := got.(float64); !ok || math.Abs(g-want) > 1e-9 {
		t.Fatalf("got %v want %v", got, want)
	}
}

func eq(t *testing.T, got, want any) {
	t.Helper()
	g, w := js(t, got), js(t, want)
	if g != w {
		t.Fatalf("got %s want %s", g, w)
	}
}

func deepEq(t *testing.T, got, want any, msg string) {
	t.Helper()
	var d []string
	diff("", rt(t, got), rt(t, want), &d)
	if len(d) > 0 {
		t.Fatalf("%s: %s", msg, strings.Join(d, "\n"))
	}
}

// ---------------------------------------------------------------- original JS test stats

func TestEmptyPayloadShape(t *testing.T) {
	p := mk().Compute(tNOW)
	for _, k := range []string{"windows", "by", "heatmap", "busiestHour", "streak", "records"} {
		if _, ok := p[k]; !ok {
			t.Fatal(k)
		}
	}
	hm := a(p["heatmap"])
	if len(hm) != 7 {
		t.Fatal("heatmap rows")
	}
	for _, r := range hm {
		if len(a(r)) != 24 {
			t.Fatal("heatmap cols")
		}
		for _, v := range a(r) {
			if v != 0.0 {
				t.Fatal("non-zero")
			}
		}
	}
	eq(t, p["streak"], map[string]any{"current": 0, "best": 0})
	rec := m(p["records"])
	for _, k := range []string{"longestSession", "biggestCall", "mostSubagents", "mostTokensDay", "peakParallel", "bestCacheHit", "nightOwlHour"} {
		if _, ok := rec[k]; !ok {
			t.Fatal(k)
		}
	}
}

func TestWindows(t *testing.T) {
	s := mk()
	for _, x := range []struct {
		ts          float64
		api, billed float64
	}{{at(0, 2, 0), 1, 0.5}, {at(0, 9, 0), 2, 0.5}, {at(1, 23, 0), 4, 0}, {at(3, 10, 0), 8, 0}, {at(10, 10, 0), 16, 0}, {at(40, 10, 0), 32, 0}} {
		s.AddUsage(usage(func(u *Usage) { u.Ts, u.ApiEquivalentUsd, u.BilledUsd = x.ts, f(x.api), f(x.billed) }))
	}
	w := m(s.Compute(tNOW)["windows"])
	close9(t, m(w["today"])["apiEquivalentUsd"], 3)
	close9(t, m(w["d7"])["apiEquivalentUsd"], 15)
	close9(t, m(w["d30"])["apiEquivalentUsd"], 31)
	close9(t, m(w["today"])["billedUsd"], 1)
	close9(t, m(w["d7"])["billedUsd"], 1)
}

func TestIdempotentPerKey(t *testing.T) {
	s := mk()
	u := usage(func(u *Usage) { u.ApiEquivalentUsd = f(5) })
	s.AddUsage(u)
	s.AddUsage(u)
	s.AddUsage(u)
	close9(t, m(m(s.Compute(tNOW)["windows"])["today"])["apiEquivalentUsd"], 5)
	if !same(s.Compute(tNOW), s.Compute(tNOW)) {
		t.Fatal("compute is memoized")
	}
}

func TestBreakdowns(t *testing.T) {
	s := mk()
	for _, x := range []struct {
		model, prov, proj, harness string
		api                        float64
	}{
		{"m1", "anthropic", "pa", "claude", 1}, {"m1", "anthropic", "pb", "claude", 2}, {"m2", "nvidia-nim", "pa", "omp", 4}, {"m3", "openai", "pa", "codex", 8},
	} {
		s.AddUsage(usage(func(u *Usage) {
			u.Model, u.Provider, u.Project, u.Harness, u.ApiEquivalentUsd = x.model, x.prov, x.proj, x.harness, f(x.api)
		}))
	}
	by := m(s.Compute(tNOW)["by"])
	for _, c := range []struct {
		dim, name string
		v         float64
	}{
		{"model", "m1", 3}, {"model", "m2", 4}, {"model", "m3", 8}, {"provider", "anthropic", 3}, {"provider", "nvidia-nim", 4},
		{"provider", "openai", 8}, {"project", "pa", 13}, {"project", "pb", 2}, {"harness", "claude", 3}, {"harness", "omp", 4}, {"harness", "codex", 8},
	} {
		close9(t, find(by[c.dim], "name", c.name)["apiEquivalentUsd"], c.v)
	}
	if find(by["model"], "name", "nonexistent") != nil {
		t.Fatal("unexpected")
	}
	// sorted by api desc
	if m(a(by["model"])[0])["name"] != "m3" {
		t.Fatal("order")
	}
}

func sess(id, harness, parent string, st, la float64) SessionInfo {
	return SessionInfo{ID: id, Harness: harness, ParentID: parent, StartedAt: st, LastActivityAt: la, Project: sp("p")}
}

func TestSessionCountsPerHarness(t *testing.T) {
	s := mk()
	s.UpsertSession(sess("c1", "claude", "", at(0, 1, 0), at(0, 2, 0)))
	s.UpsertSession(sess("c2", "claude", "", at(0, 3, 0), at(0, 4, 0)))
	s.UpsertSession(sess("o1", "omp", "", at(0, 5, 0), at(0, 6, 0)))
	s.UpsertSession(sess("c1", "claude", "", at(0, 1, 0), at(0, 2, 30)))
	by := m(s.Compute(tNOW)["by"])
	eq(t, find(by["harness"], "name", "claude")["sessions"], 2)
	eq(t, find(by["harness"], "name", "omp")["sessions"], 1)
}

func TestHeatmapAndBusiestHour(t *testing.T) {
	s := mk()
	s.AddUsage(usage(func(u *Usage) { u.Ts, u.Tokens = at(2, 14, 5), tok(1000, 1000, 0, 0) }))
	s.AddUsage(usage(func(u *Usage) { u.Ts, u.Tokens = at(2, 14, 40), tok(1000, 1000, 0, 0) }))
	s.AddUsage(usage(func(u *Usage) { u.Ts, u.Tokens = at(5, 14, 1), tok(1000, 1000, 0, 0) }))
	s.AddUsage(usage(func(u *Usage) { u.Ts, u.Tokens = at(4, 9, 0), tok(10, 10, 0, 0) }))
	p := s.Compute(tNOW)
	type cell struct{ d, h int }
	var cells []cell
	for d, r := range a(p["heatmap"]) {
		for h, v := range a(r) {
			if n(v) > 0 {
				cells = append(cells, cell{d, h})
			}
		}
	}
	if len(cells) != 3 {
		t.Fatal(cells)
	}
	dow := func(daysAgo int) int { return int(time.UnixMilli(int64(at(daysAgo, 0, 0))).UTC().Weekday()) }
	got := map[int]bool{}
	for _, c := range cells {
		if c.h == 14 {
			got[c.d] = true
		}
	}
	if !got[dow(2)] || !got[dow(5)] || len(got) != 2 {
		t.Fatal(cells)
	}
	eq(t, p["busiestHour"], 14)
}

func TestStreaks(t *testing.T) {
	s := mk()
	for _, d := range []int{0, 1, 2, 5, 6, 7, 8} {
		s.AddUsage(usage(func(u *Usage) { u.Ts = at(d, 10, 0) }))
	}
	eq(t, s.Compute(tNOW)["streak"], map[string]any{"current": 3, "best": 4})
	s2 := mk()
	for _, d := range []int{3, 4, 5} {
		s2.AddUsage(usage(func(u *Usage) { u.Ts = at(d, 1, 0) }))
		s2.AddUsage(usage(func(u *Usage) { u.Ts = at(d, 20, 0) }))
	}
	eq(t, s2.Compute(tNOW)["streak"], map[string]any{"current": 0, "best": 3})
}

func TestRecords(t *testing.T) {
	s := mk()
	s.UpsertSession(sess("s-short", "claude", "", at(1, 10, 0), at(1, 10, 20)))
	s.UpsertSession(sess("s-long", "omp", "", at(2, 8, 0), at(2, 13, 0)))
	s.AddUsage(usage(func(u *Usage) {
		u.Ts, u.Model, u.Tokens, u.ApiEquivalentUsd = at(3, 10, 0), "small-model", tok(10, 10, 0, 0), f(0.01)
	}))
	s.AddUsage(usage(func(u *Usage) {
		u.Ts, u.Model, u.Tokens, u.ApiEquivalentUsd = at(4, 10, 0), "huge-model", tok(900000, 100000, 0, 0), f(20)
	}))
	s.AddUsage(usage(func(u *Usage) {
		u.Ts, u.Model, u.Tokens, u.ApiEquivalentUsd = at(4, 11, 0), "small-model", tok(1000, 1000, 0, 0), f(0.1)
	}))
	r := m(s.Compute(tNOW)["records"])
	ls := m(r["longestSession"])
	eq(t, ls["id"], "s-long")
	eq(t, ls["durationMs"], 5*tH)
	bc := m(r["biggestCall"])
	eq(t, bc["model"], "huge-model")
	eq(t, bc["tokens"], 1000000)
	eq(t, bc["apiEquivalentUsd"], 20)
	eq(t, r["mostTokensDay"], map[string]any{"day": "2025-06-11", "tokens": 1002000})
}

func TestMostSubagentsAndPeakParallel(t *testing.T) {
	s := mk()
	s.UpsertSession(sess("orch", "claude", "", at(0, 1, 0), at(0, 5, 0)))
	for i := 0; i < 4; i++ {
		s.UpsertSession(sess(fmt.Sprintf("sub%d", i), "claude", "orch", at(0, 2, 0), at(0, 3, 0)))
	}
	s.UpsertSession(sess("orch2", "claude", "", at(1, 1, 0), at(1, 2, 0)))
	s.UpsertSession(sess("only", "claude", "orch2", at(1, 1, 0), at(1, 2, 0)))
	ms := m(m(s.Compute(tNOW)["records"])["mostSubagents"])
	eq(t, ms["id"], "orch")
	eq(t, ms["count"], 4)

	p := mk()
	base := at(1, 10, 0)
	p.UpsertSession(sess("a", "claude", "", base, base+4*tH))
	p.UpsertSession(sess("b", "omp", "", base+tH, base+3*tH))
	p.UpsertSession(sess("c", "codex", "", base+2*tH, base+5*tH))
	p.UpsertSession(sess("d", "vibe", "", base+6*tH, base+7*tH))
	eq(t, m(m(p.Compute(tNOW)["records"])["peakParallel"])["count"], 3)
}

func TestBestCacheHitAndNightOwl(t *testing.T) {
	s := mk()
	s.AddUsage(usage(func(u *Usage) { u.Ts, u.Tokens = at(2, 3, 30), tok(100, 10, 9000, 0) }))
	s.AddUsage(usage(func(u *Usage) { u.Ts, u.Tokens = at(3, 15, 0), tok(5000, 10, 0, 0) }))
	r := m(s.Compute(tNOW)["records"])
	if r["bestCacheHit"] == nil {
		t.Fatal("bestCacheHit")
	}
	close9(t, m(r["bestCacheHit"])["rate"], 9000.0/9100)
	eq(t, r["nightOwlHour"], 3)
}

func TestComputeDeterministic(t *testing.T) {
	build := func() any {
		s := mk()
		for d := 0; d < 20; d++ {
			u := usage(func(u *Usage) { u.Ts = at(d, (d*7)%24, 0) })
			u.Key = fmt.Sprintf("det%d", d)
			s.AddUsage(u)
		}
		return s.Compute(tNOW)
	}
	x, y := build(), build()
	deepEq(t, x, y, "deterministic")
	eq(t, m(m(x)["records"])["mostTokensDay"].(map[string]any)["day"], "2025-06-15") // tie: first inserted day wins
}

// ---------------------------------------------------------------- original JS test stats-models

func use(st *Stats, daysAgo float64, mod func(*Usage)) {
	u := Usage{Key: nextKey("k"), Ts: tNOW - daysAgo*tD - tH, Harness: "omp", Provider: "nim", Model: "big", Project: "p",
		Tokens: tok(1000, 100, 1000, 0), ApiEquivalentUsd: f(1), BilledUsd: f(0), DurationMs: f(2000), TtftMs: f(500), SpeedBasis: "measured", CacheSavedUsd: f(0.5)}
	if mod != nil {
		mod(&u)
	}
	st.AddUsage(u)
}

func TestCompareRows(t *testing.T) {
	st := mk()
	use(st, 0, nil)
	use(st, 0, func(u *Usage) { u.Harness, u.SpeedBasis, u.TtftMs, u.DurationMs = "claude", "estimated", nil, f(4000) })
	use(st, 3, nil)
	use(st, 20, func(u *Usage) { u.Model = "old" })
	today := st.Compare("today", tNOW)
	if len(today) != 1 {
		t.Fatal(len(today))
	}
	r := m(today[0])
	eq(t, r["calls"], 2)
	eq(t, r["harnesses"], []string{"claude", "omp"})
	eq(t, r["speedBasis"], "mixed")
	if !(n(r["tpsP50"]) > 0 && n(r["tpsP90"]) >= n(r["tpsP50"])) {
		t.Fatal(r)
	}
	if !(n(r["ttftP50"]) > 300 && n(r["ttftP50"]) < 800) {
		t.Fatal(r["ttftP50"])
	}
	eq(t, r["cacheSavedUsd"], 1)
	eq(t, r["cacheRatio"], 2000.0/4000)
	eq(t, m(r["tokens"])["total"], 4200)
	eq(t, m(st.Compare("d7", tNOW)[0])["calls"], 3)
	eq(t, len(st.Compare("d30", tNOW)), 2)
	eq(t, m(st.Compare("bogus", tNOW)[0])["calls"], 3)
}

func byModel(rows []any) map[string]map[string]any {
	o := map[string]map[string]any{}
	for _, r := range rows {
		o[m(r)["model"].(string)] = m(r)
	}
	return o
}

func TestCompareUnpricedAndBasis(t *testing.T) {
	st := mk()
	use(st, 0, func(u *Usage) { u.CacheSavedUsd = nil })
	use(st, 0, func(u *Usage) { u.Model, u.SpeedBasis, u.TtftMs = "est", "estimated", nil })
	use(st, 0, func(u *Usage) { u.Model, u.DurationMs, u.SpeedBasis = "none", nil, "" })
	by := byModel(st.Compare("today", tNOW))
	eq(t, by["big"]["cacheSavedUsd"], nil)
	eq(t, by["big"]["speedBasis"], "measured")
	eq(t, by["est"]["speedBasis"], "estimated")
	eq(t, by["none"]["speedBasis"], nil)
	eq(t, by["none"]["tpsP50"], nil)
}

func TestProviderHealthErrors(t *testing.T) {
	st := mk()
	use(st, 0, nil)
	use(st, 0, func(u *Usage) {
		u.StopReason, u.ErrorStatus, u.ErrorText, u.SpeedBasis, u.DurationMs, u.TtftMs, u.Tokens, u.Ts, u.CacheSavedUsd = "error", ip(530), "HTML error page (status 530)", "", nil, nil, tok(0, 0, 0, 0), tNOW-5000, nil
	})
	use(st, 0, func(u *Usage) {
		u.StopReason, u.ErrorStatus, u.ErrorText, u.Ts, u.Tokens, u.CacheSavedUsd = "error", ip(429), "rate limited", tNOW-1000, tok(0, 0, 0, 0), nil
	})
	use(st, 0, func(u *Usage) { u.StopReason = "aborted" })
	h := m(st.ProviderHealth("today", tNOW)[0])
	eq(t, h["provider"], "nim")
	eq(t, h["calls"], 4)
	eq(t, h["errors"], 2)
	eq(t, h["errorRate"], 0.5)
	eq(t, h["byStatus"], map[string]any{"429": 1, "530": 1})
	eq(t, h["byKind"], map[string]any{"rate_limit": 1, "tunnel": 1})
	eq(t, h["lastErrorAt"], tNOW-1000)
	eq(t, h["lastErrorText"], "rate limited")
	eq(t, m(st.Compare("today", tNOW)[0])["errors"], 2)
}

func TestReplaceReversesExactly(t *testing.T) {
	st := mk()
	a0 := Usage{Key: "x", Ts: tNOW - tH, Harness: "omp", Provider: "p", Model: "m", Tokens: tok(10, 100, 0, 0), DurationMs: f(2000), TtftMs: f(1000), SpeedBasis: "measured"}
	st.AddUsage(a0)
	st.AddUsage(a0)
	once := rt(t, st.Compare("today", tNOW))
	eq(t, m(a(once)[0])["calls"], 1)
	a1 := a0
	a1.DurationMs = f(11000)
	st.AddUsage(a1)
	if js(t, m(st.Compare("today", tNOW)[0])["tpsP50"]) == js(t, m(a(once)[0])["tpsP50"]) {
		t.Fatal("speed should change")
	}
	st.AddUsage(a0)
	deepEq(t, st.Compare("today", tNOW), once, "back to the original numbers")
	e := a0
	e.Key, e.StopReason, e.ErrorStatus, e.ErrorText, e.Ts = "e", "error", ip(503), "down", tNOW-100
	st.AddUsage(e)
	eq(t, m(st.ProviderHealth("today", tNOW)[0])["lastErrorAt"], tNOW-100)
	e2 := e
	e2.StopReason, e2.ErrorStatus = "stop", nil
	st.AddUsage(e2)
	h := m(st.ProviderHealth("today", tNOW)[0])
	eq(t, h["errors"], 0)
	eq(t, h["lastErrorAt"], nil)
	eq(t, h["byStatus"], map[string]any{})
}

func TestModelArchiveRoundTrip(t *testing.T) {
	a0 := mk()
	for d := 0; d < 3; d++ {
		use(a0, float64(d), nil)
	}
	use(a0, 0, func(u *Usage) { u.StopReason, u.ErrorStatus, u.ErrorText, u.SpeedBasis = "error", ip(530), "x", "" })
	arch := rt(t, a0.ExportArchive(tNOW))
	if len(m(m(arch)["models"])) != 3 {
		t.Fatal("models days")
	}
	before := rt(t, a0.Compare("d30", tNOW))
	a0.LoadArchive(arch)
	deepEq(t, a0.Compare("d30", tNOW), before, "reload over the same live data")

	b := mk()
	b.LoadArchive(arch)
	rows := b.Compare("d30", tNOW)
	eq(t, m(rows[0])["calls"], m(a(before)[0])["calls"])
	eq(t, m(rows[0])["errors"], 1)
	eq(t, m(rows[0])["tpsP50"], m(a(before)[0])["tpsP50"])

	c := mk()
	c.LoadArchive(arch)
	use(c, 0, nil)
	eq(t, m(c.Compare("today", tNOW)[0])["calls"], 2)

	tm := rt(t, arch).(map[string]any)
	for _, cells := range m(tm["models"]) {
		for _, cell := range m(cells) {
			m(cell)["e"] = 1.0
			m(cell)["le"] = "<html>" + strings.Repeat("x", 500)
			break
		}
		break
	}
	d := mk()
	d.LoadArchive(tm)
	_ = d.ExportArchive(tNOW) // must not panic; the '<' check belongs to the real sanitizeError (perf package)
}

func TestModelArchiveCorruptAndCap(t *testing.T) {
	a0 := mk()
	use(a0, 0, nil)
	arch := m(rt(t, a0.ExportArchive(tNOW)))
	for _, bad := range []any{nil, 5.0, "x", []any{}, map[string]any{"2025-06-15": 7.0},
		map[string]any{"2025-06-15": map[string]any{"omp|nim|big": map[string]any{"n": "x", "hm": map[string]any{"a": "b"}}}}} {
		cp := map[string]any{}
		for k, v := range arch {
			cp[k] = v
		}
		cp["models"] = bad
		b := mk()
		b.LoadArchive(cp)
		b.Compare("d30", tNOW)
		b.ExportArchive(tNOW)
	}
	old := map[string]any{}
	for k, v := range arch {
		if k != "models" {
			old[k] = v
		}
	}
	c := mk()
	c.LoadArchive(old)
	eq(t, len(c.Compare("d30", tNOW)), 0)

	many := mk()
	for i := 0; i < 100; i++ {
		use(many, 0, func(u *Usage) { u.Model = fmt.Sprintf("m%d", i) })
	}
	ex := m(rt(t, many.ExportArchive(tNOW)))
	for _, cells := range m(ex["models"]) {
		eq(t, len(m(cells)), 64)
	}
}

func TestCompareApiNullAndArchive(t *testing.T) {
	st := mk()
	use(st, 0, func(u *Usage) { u.Model, u.ApiEquivalentUsd, u.CacheSavedUsd = "selfhost", nil, nil })
	use(st, 0, func(u *Usage) { u.Model = "priced" })
	use(st, 0, func(u *Usage) { u.Model, u.ApiEquivalentUsd, u.CacheSavedUsd = "mixed", nil, nil })
	use(st, 0, func(u *Usage) { u.Model, u.ApiEquivalentUsd = "mixed", f(2) })
	for i, s := range []*Stats{st, nil} {
		if i == 1 {
			s = mk()
			s.LoadArchive(rt(t, st.ExportArchive(tNOW)))
		}
		by := byModel(s.Compare("today", tNOW))
		eq(t, by["selfhost"]["apiEquivalentUsd"], nil)
		eq(t, by["priced"]["apiEquivalentUsd"], 1)
		eq(t, by["mixed"]["apiEquivalentUsd"], 2)
	}
}

// ---------------------------------------------------------------- original JS test stats-daily

func useD(st *Stats, daysAgo float64, mod func(*Usage)) {
	u := Usage{Key: nextKey("d"), Ts: tNOW - daysAgo*tD - tH, Harness: "omp", Provider: "nim", Model: "big", Project: "p",
		Tokens: tok(100, 50, 30, 10), ApiEquivalentUsd: f(1), BilledUsd: f(0.25), CacheSavedUsd: f(0.1), DurationMs: f(3000), TtftMs: f(1000), SpeedBasis: "measured"}
	if mod != nil {
		mod(&u)
	}
	st.AddUsage(u)
}

func noSpeed(u *Usage) { u.DurationMs, u.TtftMs, u.SpeedBasis = nil, nil, "" }

func TestDailyEmptyAndClamp(t *testing.T) {
	st := mk()
	res := st.Daily(5.0, tNOW)
	eq(t, res["days"], 5)
	eq(t, res["tz"], 0)
	eq(t, res["from"], "2025-06-11")
	rows := a(res["rows"])
	eq(t, len(rows), 5)
	eq(t, m(rows[0])["day"], "2025-06-11")
	eq(t, m(rows[4])["day"], "2025-06-15")
	for _, r := range rows {
		row := m(r)
		eq(t, row["calls"], 0)
		eq(t, row["errorRate"], nil)
		eq(t, row["tokens"], map[string]any{"cacheRead": 0, "cacheWrite": 0, "in": 0, "out": 0, "total": 0})
		eq(t, row["apiEquivalentUsd"], nil)
		eq(t, row["billedUsd"], 0)
		eq(t, row["partial"], false)
		eq(t, row["cacheHit"], nil)
		eq(t, row["cacheSavedUsd"], nil)
		eq(t, row["speedTps"], nil)
		eq(t, row["speedBasis"], nil)
		eq(t, row["models"], []any{})
	}
	eq(t, st.Daily(0, tNOW)["days"], 1)
	eq(t, len(a(st.Daily(0, tNOW)["rows"])), 1)
	eq(t, st.Daily(500, tNOW)["days"], 90)
	eq(t, len(a(st.Daily(500, tNOW)["rows"])), 90)
	eq(t, st.Daily("not-a-number", tNOW)["days"], 30)
	eq(t, st.Daily("", tNOW)["days"], 30)
	eq(t, st.Daily(nil, tNOW)["days"], 30)
}

func dailyByDay(res map[string]any) map[string]map[string]any {
	o := map[string]map[string]any{}
	for _, r := range a(res["rows"]) {
		o[m(r)["day"].(string)] = m(r)
	}
	return o
}

func TestDailyTotals(t *testing.T) {
	st := mk()
	useD(st, 0, func(u *Usage) {
		u.ApiEquivalentUsd, u.BilledUsd, u.CacheSavedUsd, u.Ts = f(1), f(0.5), f(0.2), tNOW-2*tH
	})
	useD(st, 0, func(u *Usage) {
		u.ApiEquivalentUsd, u.BilledUsd, u.CacheSavedUsd, u.Tokens, u.Ts = nil, nil, nil, tok(10, 5, 0, 0), tNOW-tH
		noSpeed(u)
	})
	useD(st, 1, func(u *Usage) { u.ApiEquivalentUsd, u.BilledUsd, u.CacheSavedUsd, u.Ts = f(2), f(0), nil, tNOW-tD-tH })
	useD(st, 2, func(u *Usage) {
		u.ApiEquivalentUsd, u.BilledUsd, u.CacheSavedUsd, u.Tokens, u.Ts = nil, nil, nil, tok(0, 0, 0, 0), tNOW-2*tD-tH
		noSpeed(u)
		u.StopReason, u.ErrorStatus, u.ErrorText = "error", ip(429), "rate limited"
	})
	useD(st, 3, func(u *Usage) {
		u.ApiEquivalentUsd, u.BilledUsd, u.CacheSavedUsd, u.Tokens, u.Ts = nil, nil, nil, tok(7, 3, 0, 0), tNOW-3*tD-tH
		noSpeed(u)
	})
	by := dailyByDay(st.Daily(5.0, tNOW))
	td := by["2025-06-15"]
	eq(t, td["calls"], 2)
	eq(t, td["pricedCalls"], 1)
	eq(t, td["unpricedCalls"], 1)
	eq(t, td["partial"], true)
	eq(t, td["apiEquivalentUsd"], 1)
	eq(t, td["billedUsd"], 0.5)
	eq(t, td["tokens"], map[string]any{"cacheRead": 30, "cacheWrite": 10, "in": 110, "out": 55, "total": 205})
	eq(t, td["cacheSavedUsd"], 0.2)
	close9(t, td["cacheHit"], 30.0/150)
	eq(t, td["speedBasis"], "measured")
	if n(td["speedTps"]) <= 0 {
		t.Fatal("speed")
	}
	eq(t, td["errors"], 0)
	eq(t, td["errorRate"], 0)
	y := by["2025-06-14"]
	eq(t, y["calls"], 1)
	eq(t, y["apiEquivalentUsd"], 2)
	eq(t, y["partial"], false)
	eq(t, y["cacheSavedUsd"], nil)
	e := by["2025-06-13"]
	eq(t, e["errors"], 1)
	eq(t, e["errorRate"], 1)
	eq(t, e["apiEquivalentUsd"], nil)
	eq(t, e["pricedCalls"], 0)
	eq(t, e["unpricedCalls"], 1)
	eq(t, e["speedTps"], nil)
	eq(t, e["speedBasis"], nil)
	un := by["2025-06-12"]
	eq(t, un["apiEquivalentUsd"], nil)
	eq(t, un["billedUsd"], 0)
	eq(t, un["calls"], 1)
}

func TestDailyArchiveVsLive(t *testing.T) {
	a0 := mk()
	useD(a0, 0, func(u *Usage) { u.Ts, u.ApiEquivalentUsd, u.DurationMs, u.TtftMs = tNOW-3*tH, f(1), f(2000), f(500) })
	useD(a0, 0, func(u *Usage) {
		u.Ts, u.ApiEquivalentUsd, u.Model, u.DurationMs, u.TtftMs = tNOW-2*tH, f(2), "other", f(4000), f(500)
	})
	useD(a0, 1, func(u *Usage) { u.Ts, u.ApiEquivalentUsd = tNOW-tD-tH, f(3) })
	arch := rt(t, a0.ExportArchive(tNOW))
	expected := rt(t, a0.Daily(3.0, tNOW))
	b := mk()
	b.LoadArchive(arch)
	deepEq(t, b.Daily(3.0, tNOW), expected, "archive-only matches")
	useD(b, 0, func(u *Usage) { u.Ts, u.ApiEquivalentUsd = tNOW-tH, f(0.5) })
	after := rt(t, b.Daily(3.0, tNOW))
	deepEq(t, a(m(after)["rows"])[2], a(m(expected)["rows"])[2], "today stays the richer archived cell")
	useD(b, 0, func(u *Usage) { u.Ts, u.ApiEquivalentUsd = tNOW-5*tH, f(0.5) })
	useD(b, 0, func(u *Usage) { u.Ts, u.ApiEquivalentUsd = tNOW-6*tH, f(0.5) })
	r := m(a(b.Daily(3.0, tNOW)["rows"])[2])
	eq(t, r["calls"], 3)
	eq(t, r["pricedCalls"], 3)
	close9(t, r["apiEquivalentUsd"], 1.5)
}

func TestDailyArchiveWithoutModels(t *testing.T) {
	a0 := mk()
	useD(a0, 0, nil)
	arch := m(rt(t, a0.ExportArchive(tNOW)))
	delete(arch, "models")
	b := mk()
	b.LoadArchive(arch)
	row := m(a(b.Daily(1.0, tNOW)["rows"])[0])
	eq(t, row["calls"], 1)
	eq(t, m(row["tokens"])["total"], 190)
	eq(t, row["errorRate"], nil)
	eq(t, row["speedTps"], nil)
	eq(t, row["speedBasis"], nil)
	eq(t, row["cacheSavedUsd"], nil)
}

func TestDailyModelsTop8(t *testing.T) {
	st := mk()
	for i := 0; i < 10; i++ {
		useD(st, 0, func(u *Usage) {
			u.Model, u.Tokens, u.Ts = fmt.Sprintf("m%d", i), tok(int64(10+i*10), 0, 0, 0), tNOW-tH-float64(i)
			if i%2 == 0 {
				u.ApiEquivalentUsd = f(float64(i + 1))
			} else {
				u.ApiEquivalentUsd = nil
			}
			noSpeed(u)
		})
	}
	row := m(a(st.Daily(1.0, tNOW)["rows"])[0])
	models := a(row["models"])
	eq(t, len(models), 8)
	eq(t, m(models[0])["model"], "m9")
	eq(t, m(models[0])["apiEquivalentUsd"], nil)
	eq(t, m(models[0])["calls"], 1)
	eq(t, find(models, "model", "m8")["apiEquivalentUsd"], 9)
	c := mk()
	useD(c, 0, func(u *Usage) { u.Model = strings.Repeat("x", 200) })
	eq(t, len(m(a(m(a(c.Daily(1.0, tNOW)["rows"])[0])["models"])[0])["model"].(string)), 120)
}

// ---------------------------------------------------------------- original JS test stats-projects

func usageP(mod func(*Usage)) Usage {
	u := Usage{Key: nextKey("pk"), Ts: tNOW - tH, Harness: "claude", Provider: "anthropic", Model: "m-a", Project: "legacy",
		Tokens: tok(100, 50, 0, 0), ApiEquivalentUsd: f(1), BilledUsd: f(0), SessionID: "s1", ProjectKey: "alpha#aaaaaa", ProjectName: "alpha", Branch: "main"}
	if mod != nil {
		mod(&u)
	}
	return u
}

func TestProjectsGrouping(t *testing.T) {
	s := mk()
	s.AddUsage(usageP(func(u *Usage) { u.ApiEquivalentUsd, u.SessionID, u.Ts = f(1), "s1", tNOW-3*tH }))
	s.AddUsage(usageP(func(u *Usage) { u.ApiEquivalentUsd, u.Branch, u.SessionID, u.Ts = f(2), "feat", "s2", tNOW-2*tH }))
	s.AddUsage(usageP(func(u *Usage) {
		u.ApiEquivalentUsd, u.ProjectKey, u.ProjectName, u.SessionID = f(4), "beta#bbbbbb", "beta", "s3"
	}))
	list := s.Projects("all", tNOW)
	al := find(list, "key", "alpha#aaaaaa")
	eq(t, al["name"], "alpha")
	close9(t, al["usd"], 3)
	eq(t, al["partial"], false)
	eq(t, al["tokens"], 300)
	eq(t, al["sessions"], 2)
	eq(t, al["lastTs"], tNOW-2*tH)
	eq(t, len(a(al["branches"])), 2)
	feat := find(al["branches"], "branch", "feat")
	close9(t, feat["usd"], 2)
	eq(t, feat["tokens"], 150)
	eq(t, feat["sessions"], 1)
	eq(t, feat["lastTs"], tNOW-2*tH)
	for _, k := range []string{"branch", "usd", "partial", "tokens", "sessions", "activeMs", "lastTs"} {
		if _, ok := feat[k]; !ok {
			t.Fatal(k)
		}
	}
	close9(t, find(list, "key", "beta#bbbbbb")["usd"], 4)
	eq(t, m(list[0])["key"], "beta#bbbbbb")
}

func TestProjectsUnpricedAndPartial(t *testing.T) {
	s := mk()
	s.AddUsage(usageP(func(u *Usage) { u.ApiEquivalentUsd, u.BilledUsd = nil, nil }))
	s.AddUsage(usageP(func(u *Usage) { u.ApiEquivalentUsd, u.BilledUsd = nil, nil }))
	p := find(s.Projects("all", tNOW), "key", "alpha#aaaaaa")
	eq(t, p["usd"], nil)
	eq(t, m(a(p["branches"])[0])["usd"], nil)
	eq(t, p["tokens"], 300)
	s2 := mk()
	s2.AddUsage(usageP(func(u *Usage) { u.ApiEquivalentUsd = f(2) }))
	s2.AddUsage(usageP(func(u *Usage) { u.ApiEquivalentUsd, u.BilledUsd = nil, nil }))
	p = find(s2.Projects("all", tNOW), "key", "alpha#aaaaaa")
	close9(t, p["usd"], 2)
	eq(t, p["partial"], true)
}

func TestProjectsRanges(t *testing.T) {
	s := mk()
	for _, x := range []struct {
		k, nm string
		ts    float64
	}{{"today#000001", "today", tNOW - tH}, {"wk#000002", "wk", tNOW - 3*tD}, {"mo#000003", "mo", tNOW - 20*tD}, {"old#000004", "old", tNOW - 60*tD}} {
		s.AddUsage(usageP(func(u *Usage) { u.ProjectKey, u.ProjectName, u.Ts = x.k, x.nm, x.ts }))
	}
	names := func(r string) []string {
		var out []string
		for _, p := range s.Projects(r, tNOW) {
			out = append(out, m(p)["name"].(string))
		}
		sortStrings(out)
		return out
	}
	eq(t, names("today"), []string{"today"})
	eq(t, names("7d"), []string{"today", "wk"})
	eq(t, names("30d"), []string{"mo", "today", "wk"})
	eq(t, names("all"), []string{"mo", "old", "today", "wk"})
}

func sortStrings(x []string) {
	for i := 1; i < len(x); i++ {
		for j := i; j > 0 && x[j] < x[j-1]; j-- {
			x[j], x[j-1] = x[j-1], x[j]
		}
	}
}

func TestProjectsActiveMs(t *testing.T) {
	s := mk()
	t0 := tNOW - 5*tH
	for _, mi := range []float64{0, 3, 4, 30, 35} {
		s.AddUsage(usageP(func(u *Usage) { u.SessionID, u.Ts = "A", t0+mi*60000.0 }))
	}
	for _, mi := range []float64{1, 20} {
		s.AddUsage(usageP(func(u *Usage) { u.SessionID, u.Ts = "B", t0+mi*60000.0 }))
	}
	p := find(s.Projects("all", tNOW), "key", "alpha#aaaaaa")
	eq(t, p["activeMs"], 9*60000.0)
	eq(t, p["sessions"], 2)
	eq(t, m(a(p["branches"])[0])["activeMs"], 9*60000.0)
}

func TestProjectsLegacyAndRepeatedKey(t *testing.T) {
	s := mk()
	s.AddUsage(Usage{Key: "legacy1", Ts: tNOW - 1000, Harness: "claude", Provider: "anthropic", Model: "m", Project: "p", Tokens: tok(1, 1, 0, 0), ApiEquivalentUsd: f(1), BilledUsd: f(0)})
	eq(t, len(s.Projects("all", tNOW)), 0)
	s.Compute(tNOW)
	s2 := mk()
	u := usageP(func(u *Usage) { u.ApiEquivalentUsd = f(2) })
	s2.AddUsage(u)
	s2.AddUsage(u)
	p := find(s2.Projects("all", tNOW), "key", "alpha#aaaaaa")
	close9(t, p["usd"], 2)
	eq(t, p["tokens"], 150)
}

func TestProjectsArchive(t *testing.T) {
	a0 := mk()
	a0.AddUsage(usageP(func(u *Usage) { u.ApiEquivalentUsd = f(1) }))
	a0.AddUsage(usageP(func(u *Usage) { u.ApiEquivalentUsd, u.Branch = f(2), "feat" }))
	a0.AddUsage(usageP(func(u *Usage) {
		u.ApiEquivalentUsd, u.BilledUsd, u.ProjectKey, u.ProjectName = nil, nil, "beta#bbbbbb", "beta"
	}))
	arch := rt(t, a0.ExportArchive(tNOW))
	if m(arch)["projects"] == nil {
		t.Fatal("projects missing")
	}
	b := mk()
	b.LoadArchive(arch)
	pa := find(a0.Projects("all", tNOW), "key", "alpha#aaaaaa")
	pb := find(b.Projects("all", tNOW), "key", "alpha#aaaaaa")
	close9(t, pb["usd"], n(pa["usd"]))
	eq(t, pb["tokens"], pa["tokens"])
	var brs []string
	for _, x := range a(pb["branches"]) {
		brs = append(brs, m(x)["branch"].(string))
	}
	sortStrings(brs)
	eq(t, brs, []string{"feat", "main"})
	eq(t, find(b.Projects("all", tNOW), "key", "beta#bbbbbb")["usd"], nil)

	// loading twice / replay over live does not double count
	c := mk()
	c.AddUsage(usageP(func(u *Usage) { u.ApiEquivalentUsd = f(5) }))
	arch2 := rt(t, c.ExportArchive(tNOW))
	d := mk()
	d.LoadArchive(arch2)
	d.LoadArchive(rt(t, arch2))
	p := find(d.Projects("all", tNOW), "key", "alpha#aaaaaa")
	close9(t, p["usd"], 5)
	eq(t, p["tokens"], 150)
	c.LoadArchive(arch2)
	close9(t, find(c.Projects("all", tNOW), "key", "alpha#aaaaaa")["usd"], 5)

	// archives without projects
	noP := m(rt(t, arch2))
	delete(noP, "projects")
	e := mk()
	e.LoadArchive(noP)
	eq(t, len(e.Projects("all", tNOW)), 0)
	e.Compute(tNOW)
	e.ExportArchive(tNOW)
}

func TestProjectsArchiveCap(t *testing.T) {
	a0 := mk()
	for i := 0; i < 100; i++ {
		a0.AddUsage(usageP(func(u *Usage) {
			u.ProjectKey, u.ProjectName, u.SessionID, u.ApiEquivalentUsd = fmt.Sprintf("p%d#%06d", i, i), fmt.Sprintf("p%d", i), fmt.Sprintf("s%d", i), f(1)
		}))
	}
	b := mk()
	b.LoadArchive(rt(t, a0.ExportArchive(tNOW)))
	list := b.Projects("all", tNOW)
	if len(list) > 65 {
		t.Fatal(len(list))
	}
	tokens, usd, other := 0.0, 0.0, false
	for _, p := range list {
		tokens += n(m(p)["tokens"])
		if v, ok := m(p)["usd"].(float64); ok {
			usd += v
		}
		other = other || m(p)["key"] == "other"
	}
	if !other || tokens != 100*150 || math.Abs(usd-100) > 1e-9 {
		t.Fatal(other, tokens, usd)
	}
}

// ---------------------------------------------------------------- original JS test heatmap (stats.activity)

func useH(mod func(*Usage)) Usage {
	u := Usage{Key: nextKey("h"), Ts: tNOW, Harness: "claude", Provider: "anthropic", Model: "m-a", Project: "alpha", Tokens: tok(100, 50, 0, 0), ApiEquivalentUsd: f(1), BilledUsd: f(0), SessionID: "s"}
	if mod != nil {
		mod(&u)
	}
	return u
}

func TestActivityBuckets(t *testing.T) {
	s := mk()
	s.AddUsage(useH(nil))
	s.AddUsage(useH(func(u *Usage) { u.Ts = tNOW - 2*tD - 5*tH }))
	s.AddUsage(useH(func(u *Usage) { u.Ts = tNOW - 40*tD }))
	act := s.Activity(28.0, tNOW)
	eq(t, act["days"], 28)
	eq(t, act["from"], "2025-05-19")
	rows := a(act["rows"])
	eq(t, len(rows), 2)
	eq(t, []any{a(rows[0])[0], a(rows[0])[1], a(rows[1])[0], a(rows[1])[1]}, []any{25, 7, 27, 12})
	eq(t, a(rows[1])[4:], []any{150, 1, 1})

	s2 := mkAt(tNOW, 120)
	s2.AddUsage(useH(nil))
	eq(t, a(a(s2.Activity(7.0, tNOW)["rows"])[0])[1], 14)
}

func TestActivityClampFutureReplace(t *testing.T) {
	s := mk()
	u := useH(nil)
	s.AddUsage(u)
	s.AddUsage(u)
	s.AddUsage(useH(func(u *Usage) { u.Ts = tNOW + 3*tD }))
	eq(t, s.Activity(9999.0, tNOW)["days"], 90)
	eq(t, s.Activity(0.0, tNOW)["days"], 1)
	eq(t, s.Activity("abc", tNOW)["days"], 28)
	eq(t, s.Activity(nil, tNOW)["days"], 28)
	eq(t, s.Activity(" ", tNOW)["days"], 28)
	eq(t, s.Activity("Infinity", tNOW)["days"], 90)
	eq(t, s.Activity(math.Inf(1), tNOW)["days"], 90)
	rows := a(s.Activity(7.0, tNOW)["rows"])
	eq(t, len(rows), 1)
	eq(t, a(rows[0])[6], 1)
}

func TestActivityTopAndOther(t *testing.T) {
	s := mk()
	for i := 0; i < 40; i++ {
		s.AddUsage(useH(func(u *Usage) {
			u.Project, u.Model, u.Tokens = fmt.Sprintf("p%d", i), fmt.Sprintf("m%d", i), tok(int64(1000-i), 0, 0, 0)
		}))
	}
	act := s.Activity(7.0, tNOW)
	eq(t, len(a(act["projects"])), 13)
	eq(t, len(a(act["models"])), 13)
	eq(t, a(act["projects"])[12], "other")
	eq(t, a(act["projects"])[0], "p0")
	total := 0.0
	for _, r := range a(act["rows"]) {
		total += n(a(r)[4])
	}
	want := 0.0
	for i := 0; i < 40; i++ {
		want += float64(1000 - i)
	}
	eq(t, total, want)
	e := mk()
	eq(t, e.Activity(7.0, tNOW)["rows"], []any{})
	e.AddUsage(useH(nil))
	eq(t, e.Activity(7.0, tNOW)["projects"], []any{"alpha"})

	// S5: a project literally named "other" keeps labels unique
	o := mk()
	for i := 0; i < 13; i++ {
		name := fmt.Sprintf("p%d", i)
		if i == 12 {
			name = "other"
		}
		o.AddUsage(useH(func(u *Usage) { u.Key, u.Project, u.Tokens = fmt.Sprintf("k%d", i), name, tok(int64(1000-i), 0, 0, 0) }))
	}
	o.AddUsage(useH(func(u *Usage) { u.Key, u.Project, u.Tokens = "z", "other", tok(1, 0, 0, 0) }))
	cnt := 0
	for _, p := range a(o.Activity(7.0, tNOW)["projects"]) {
		if p == "other" {
			cnt++
		}
	}
	eq(t, cnt, 1)
}

// ---------------------------------------------------------------- original JS test history-models (stats parts)

func TestOldArchiveWithoutModels(t *testing.T) {
	raw := []byte(`{"days":{"2025-06-10":{"claude":{"calls":3,"tokens":300,"roots":1,"agents":1,"buckets":[[10,"anthropic","m","p",100,10,0,0,1,0,3]]}}},"records":{}}`)
	st := mk()
	st.LoadArchive(raw)
	eq(t, m(m(st.Compute(tNOW)["windows"])["d30"])["calls"], 3)
	eq(t, len(st.Compare("d30", tNOW)), 0)
	back := m(rt(t, st.ExportArchive(tNOW)))
	eq(t, m(m(m(back["days"])["2025-06-10"])["claude"])["calls"], 3)
}

func TestLargeArchiveHoldsNoPaths(t *testing.T) {
	st := mk()
	k := 0
	for d := 0; d < 400; d++ {
		for mi := 0; mi < 24; mi++ {
			u := Usage{Key: fmt.Sprintf("k%d", k), Ts: tNOW - float64(d)*tD - tH - float64(mi)*1000, Harness: map[bool]string{true: "omp", false: "claude"}[mi%2 == 1],
				Provider: fmt.Sprintf("prov%d", mi%6), Model: fmt.Sprintf("model-%d", mi), Project: "/home/secret/project-x",
				Tokens: tok(int64(1000+mi), int64(100+mi), 500, 10), DurationMs: f(float64(1000 + 37*mi + d)), TtftMs: f(float64(100 + 11*mi)), SpeedBasis: "measured",
				CacheSavedUsd: f(0.01 * float64(mi)), ApiEquivalentUsd: f(0.1), BilledUsd: f(0)}
			k++
			if mi%5 == 0 {
				u.StopReason, u.ErrorStatus, u.ErrorText = "error", ip([]int{429, 530, 503}[mi%3]), "server overloaded"
			}
			st.AddUsage(u)
		}
	}
	models := js(t, st.ExportArchive(tNOW)["models"])
	if len(models) > 8<<20 || strings.Contains(models, "/home/secret") || strings.Contains(models, "project-x") {
		t.Fatal("models section leaks or is too big", len(models))
	}
}

// ---------------------------------------------------------------- bughunt / open-findings stats cases

func TestR7_04UnpricedNullAndBp(t *testing.T) {
	now := float64(time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC).UnixMilli())
	s := mkAt(now, 0)
	u := func(key, model string, api *float64) Usage {
		x := Usage{Key: key, Ts: now - 3600e3, Harness: "claude", Provider: "x", Model: model, Project: "p", SessionID: "s", Tokens: tok(100, 10, 0, 0), ApiEquivalentUsd: api}
		if api != nil {
			x.BilledUsd = f(0)
		}
		return x
	}
	s.AddUsage(u("a", "zzz", nil))
	c := s.Compute(now)
	eq(t, m(m(c["windows"])["today"])["apiEquivalentUsd"], nil)
	eq(t, find(m(m(c["byWindow"])["today"])["model"], "name", "zzz")["apiEquivalentUsd"], nil)
	s.AddUsage(u("b", "known", f(2)))
	c = s.Compute(now)
	eq(t, m(m(c["windows"])["today"])["apiEquivalentUsd"], 2)
	eq(t, m(m(c["windows"])["today"])["partial"], true)
	eq(t, find(m(m(c["byWindow"])["today"])["model"], "name", "zzz")["apiEquivalentUsd"], nil)
	arch := rt(t, s.ExportArchive(math.NaN()))
	for _, hs := range m(m(arch)["days"]) {
		for _, cell := range m(hs) {
			for _, row := range a(m(cell)["buckets"]) {
				eq(t, len(a(row)), 11)
			}
		}
	}
	s2 := mkAt(now, 0)
	s2.LoadArchive(arch)
	eq(t, find(m(m(s2.Compute(now)["byWindow"])["today"])["model"], "name", "zzz")["apiEquivalentUsd"], nil)
}

func TestR14_01RicherArchiveWithoutCellsKeepsLive(t *testing.T) {
	t0 := float64(time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC).UnixMilli())
	s := mkAt(t0+tD, 0)
	s.AddUsage(Usage{Key: "x", Ts: t0, Harness: "claude", Provider: "p", Model: "m", ProjectKey: "P", ProjectName: "P", SessionID: "a", Tokens: tok(5, 0, 0, 0), ApiEquivalentUsd: f(1)})
	s.LoadArchive(map[string]any{"days": map[string]any{"2026-06-10": map[string]any{"claude": map[string]any{"calls": 3.0, "tokens": 100.0, "roots": 1.0, "agents": 1.0,
		"buckets": []any{[]any{12.0, "p", "m", "P", 100.0, 0.0, 0.0, 0.0, 3.0, 0.0, 3.0}}}}}})
	eq(t, len(s.Projects("all", t0+tD)), 1)
	if len(s.Compare("d30", t0+tD)) < 1 {
		t.Fatal("compare rows")
	}
}

func TestR14_02OtherProjectFolded(t *testing.T) {
	t0 := float64(time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC).UnixMilli())
	s := mkAt(t0+tD, 0)
	total := 0.0
	for i := 0; i < 70; i++ {
		total += float64(1000 - i)
		pk, br := fmt.Sprintf("p%d", i), "b"
		if i == 0 {
			pk, br = "other", "other"
		}
		s.AddUsage(Usage{Key: fmt.Sprintf("k%d", i), Ts: t0, Harness: "claude", Provider: "p", Model: "m", ProjectKey: pk, ProjectName: "x", Branch: br, SessionID: fmt.Sprintf("s%d", i), Tokens: tok(int64(1000-i), 0, 0, 0), ApiEquivalentUsd: f(1)})
	}
	cells := m(m(s.ExportArchive(t0 + tD)["projects"])["2026-06-10"])
	sum := 0.0
	for _, c := range cells {
		sum += n(m(c)["t"])
	}
	eq(t, sum, total)
}

func TestR21_01RekeyedCall(t *testing.T) {
	now := float64(time.Date(2025, 6, 15, 12, 0, 0, 0, time.UTC).UnixMilli())
	u := func(mod func(*Usage)) Usage {
		x := Usage{Key: "k", Ts: now - 3600000, Harness: "h", Provider: "p", Model: "m", Tokens: tok(10, 0, 0, 0), ApiEquivalentUsd: f(1), ProjectKey: "a#1", Branch: "main", SessionID: "s1"}
		if mod != nil {
			mod(&x)
		}
		return x
	}
	s := mkAt(now, 0)
	s.AddUsage(u(nil))
	s.AddUsage(u(func(x *Usage) { x.SessionID, x.Ts = "s2", now-7200000 }))
	p := m(s.Projects("all", now)[0])
	eq(t, p["sessions"], 1)
	eq(t, p["lastTs"], now-7200000)
	fresh := mkAt(now, 0)
	fresh.AddUsage(u(func(x *Usage) { x.SessionID, x.Ts = "s2", now-7200000 }))
	deepEq(t, s.ExportArchive(now)["projects"], fresh.ExportArchive(now)["projects"], "same archive as only the final record")
}

func TestX5ReAddingErroredKeysNotQuadratic(t *testing.T) {
	now := float64(time.Date(2026, 6, 10, 12, 0, 0, 0, time.UTC).UnixMilli())
	s := mkAt(now, 0)
	const N = 20000
	ev := func(i int) Usage {
		return Usage{Key: fmt.Sprintf("k%d", i), Ts: now - float64(i%1000)*1000, Harness: "claude", Provider: "a", Model: "m", Tokens: tok(1, 1, 0, 0), ErrorStatus: ip(500), ErrorText: "boom"}
	}
	for i := 0; i < N; i++ {
		s.AddUsage(ev(i))
	}
	t0 := time.Now()
	for i := 0; i < N; i++ {
		s.AddUsage(ev(i))
	}
	if d := time.Since(t0); d > 3*time.Second {
		t.Fatal("re-add took", d)
	}
	eq(t, m(s.ProviderHealth("d7", now)[0])["lastErrorText"], "boom")
}

func TestF10FutureUsageDoesNotSplitWindows(t *testing.T) {
	st := mk()
	base := func(key string, ts float64) Usage {
		return Usage{Key: key, Ts: ts, Harness: "claude", Provider: "anthropic", Model: "m", Project: "p", Tokens: tok(10, 0, 0, 0), ApiEquivalentUsd: f(1), BilledUsd: f(0)}
	}
	st.AddUsage(base("now", tNOW-3600000))
	st.AddUsage(base("future", tNOW+3*86400000))
	r := st.Compute(math.NaN())
	eq(t, m(m(r["windows"])["d30"])["calls"], 1)
	sum := func(arr any) float64 {
		x := 0.0
		for _, e := range a(arr) {
			x += n(m(e)["calls"])
		}
		return x
	}
	eq(t, sum(m(r["by"])["model"]), 1)
	eq(t, sum(m(m(r["byWindow"])["d30"])["model"]), 1)
	eq(t, sum(m(m(r["byWindow"])["today"])["harness"]), 1)
}

// ---------------------------------------------------------------- Go-specific

func TestForgetSession(t *testing.T) {
	s := mk()
	s.AddUsage(usageP(func(u *Usage) { u.SessionID = "A" }))
	s.AddUsage(usageP(func(u *Usage) { u.SessionID, u.Ts = "B", tNOW-tH+60000.0 }))
	s.UpsertSession(sess("A", "claude", "", tNOW-2*tH, tNOW-tH))
	s.ForgetSession("A")
	before := s.Compute(tNOW)
	s.ForgetSession("A")
	s.ForgetSession("")
	if !same(before, s.Compute(tNOW)) || s.callsOf["A"] != 0 {
		t.Fatal("forgetting an unknown session changed something")
	}
	eq(t, m(m(s.Compute(tNOW)["windows"])["today"])["calls"], 1)
	eq(t, find(s.Projects("all", tNOW), "key", "alpha#aaaaaa")["sessions"], 1)
}

func TestTzShiftedArchive(t *testing.T) {
	a0 := mkAt(tNOW, 0)
	a0.AddUsage(usage(func(u *Usage) { u.Ts = at(0, 1, 30) }))
	arch := rt(t, a0.ExportArchive(tNOW))
	b := mkAt(tNOW, -180) // 01:30 UTC is 22:30 of the previous day at UTC-3
	b.LoadArchive(arch)
	act := b.Activity(7.0, tNOW)
	row := a(a(act["rows"])[0])
	eq(t, []any{row[0], row[1]}, []any{5, 22})
}

func TestHelpers(t *testing.T) {
	for _, c := range []struct {
		s    string
		want float64
	}{{" 0x10 ", 16}, {".5", 0.5}, {"5.", 5}, {"+Infinity", math.Inf(1)}, {"1e3", 1000}} {
		if jsx.ToNumber(c.s) != c.want {
			t.Fatal(c.s)
		}
	}
	for _, s := range []string{"1_0", "-0b1", "1e", "abc", "inf", "NaN"} {
		if !math.IsNaN(jsx.ToNumber(s)) {
			t.Fatal(s)
		}
	}
	// Node: ["_x","-x",".x","@","/","~","$","1","10","9","a","A","a_b","a-b","ab","aB","Ab","b","B","z","Z"]
	want := []string{"_x", "-x", ".x", "@", "/", "~", "$", "1", "10", "9", "a", "A", "a_b", "a-b", "ab", "aB", "Ab", "b", "B", "z", "Z"}
	for i := 0; i+1 < len(want); i++ {
		if localeCompare(want[i], want[i+1]) >= 0 {
			t.Fatalf("%q !< %q", want[i], want[i+1])
		}
	}
	eq(t, jsx.RoundTo(-1e-12, 1e9), 0)
	eq(t, jsx.Round(-2.5), -2)
	eq(t, jsx.Round(2.5), 3)
}

func TestMemoIdentity(t *testing.T) {
	s := mk()
	x := s.Compute(tNOW)
	if !same(x, s.Compute(tNOW+1000)) {
		t.Fatal("same day, same version")
	}
	s.AddUsage(usage(nil))
	if same(x, s.Compute(tNOW)) {
		t.Fatal("version changed")
	}
	y := s.Compute(tNOW)
	if same(y, s.Compute(tNOW+tD)) {
		t.Fatal("day changed")
	}
}

// same reports whether two Compute results are the same memoized value.
func same(a, b map[string]any) bool {
	return a != nil && b != nil && reflect.ValueOf(a).UnsafePointer() == reflect.ValueOf(b).UnsafePointer()
}

func inZone(t *testing.T, name string) {
	t.Helper()
	loc, err := time.LoadLocation(name)
	if err != nil {
		t.Skip("no time zone data: ", err)
	}
	old := time.Local
	time.Local = loc
	t.Cleanup(func() { time.Local = old })
}

// A process that runs across the end of daylight saving: every call is on the local day and hour of its own time.
func TestLocalDaysFollowDST(t *testing.T) {
	inZone(t, "Europe/Berlin")
	ms := func(mon time.Month, d, h, min int) float64 {
		return float64(time.Date(2025, mon, d, h, min, 0, 0, time.Local).UnixMilli())
	}
	now := ms(10, 25, 12, 0) // still summer time, which ends in the next night
	s := New(Options{Now: func() float64 { return now }})
	s.AddUsage(usage(func(u *Usage) { u.Key, u.Ts = "late", ms(10, 26, 23, 30) }))
	s.AddUsage(usage(func(u *Usage) { u.Key, u.Ts = "summer", ms(7, 1, 0, 30) }))
	now = ms(10, 27, 0, 10)
	eq(t, m(m(s.Compute(now)["windows"])["today"])["calls"], 0)
	eq(t, m(m(s.Compute(ms(10, 26, 23, 59))["windows"])["today"])["calls"], 1)
	eq(t, s.Activity(1.0, now)["tz"], 60)

	// The archive keeps its days, also when it is read back at the other offset.
	arch := m(rt(t, s.ExportArchive(now)))
	days := m(arch["days"])
	if len(days) != 2 || days["2025-10-26"] == nil || days["2025-07-01"] == nil {
		t.Fatal(days)
	}
	for _, at := range []float64{now, ms(7, 2, 0, 0) + 365*tD} {
		b := New(Options{Now: func() float64 { return at }})
		b.LoadArchive(arch)
		eq(t, m(b.ExportArchive(at)["days"]), days)
	}

	// A file of the older format was labelled at one offset (here +60) all year: its summer days move.
	delete(arch, "tzAt")
	arch["tz"] = 60.0
	b := New(Options{Now: func() float64 { return now }})
	cell := m(m(days["2025-07-01"])["claude"])
	a(a(cell["buckets"])[0])[0] = 23.0
	arch["days"] = map[string]any{"2025-06-30": map[string]any{"claude": cell}}
	b.LoadArchive(arch)
	got := m(b.ExportArchive(now)["days"])
	eq(t, a(a(m(m(got["2025-07-01"])["claude"])["buckets"])[0])[0], 0)
}
