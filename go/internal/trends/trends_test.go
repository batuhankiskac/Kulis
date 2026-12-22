package trends

import (
	"math"
	"reflect"
	"strconv"
	"testing"
	"time"

	"kulis/internal/event"
	"kulis/internal/stats"
)

func eq(t *testing.T, got, want any, msg ...any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%v: got %#v, want %#v", msg, got, want)
	}
}

func get(m any, path ...string) any {
	cur := m
	for _, p := range path {
		mm, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		cur = mm[p]
	}
	return cur
}

func dayLabel(off int) string {
	return time.Date(2025, 6, 15+off, 0, 0, 0, 0, time.UTC).Format("2006-01-02")
}

func mkRow(off int, over map[string]any) map[string]any {
	r := map[string]any{
		"day": dayLabel(off), "calls": 1.0, "errors": 0.0, "errorRate": 0.0,
		"tokens":           map[string]any{"in": 100.0, "out": 50.0, "cacheRead": 0.0, "cacheWrite": 0.0, "total": 150.0},
		"apiEquivalentUsd": 1.0, "billedUsd": 0.0, "pricedCalls": 1.0, "unpricedCalls": 0.0, "partial": false,
		"cacheHit": 0.2, "cacheSavedUsd": nil, "speedTps": 100.0, "speedBasis": "measured",
		"models": []any{map[string]any{"model": "m", "tokens": 150.0, "apiEquivalentUsd": 1.0, "calls": 1.0}},
	}
	for k, v := range over {
		r[k] = v
	}
	return r
}

func seriesRows(n int, fn func(off, i int) map[string]any) []any {
	out := make([]any, n)
	for i := 0; i < n; i++ {
		out[i] = fn(i-(n-1), i)
	}
	return out
}

func emptyRow(off int) map[string]any {
	return mkRow(off, map[string]any{
		"calls": 0.0, "errors": 0.0, "errorRate": nil,
		"tokens":           map[string]any{"in": 0.0, "out": 0.0, "cacheRead": 0.0, "cacheWrite": 0.0, "total": 0.0},
		"apiEquivalentUsd": nil, "pricedCalls": 0.0, "unpricedCalls": 0.0, "partial": false,
		"cacheHit": nil, "speedTps": nil, "speedBasis": nil, "models": []any{},
	})
}

func toks(m map[string]any) map[string]any { return map[string]any{"tokens": m} }

func TestMalformed(t *testing.T) {
	nullCur := map[string]any{"tokens": 0.0, "apiEquivalentUsd": nil, "calls": 0.0, "errors": 0.0, "errorRate": nil, "cacheHit": nil, "speedTps": nil}
	nullD := map[string]any{"tokensPct": nil, "apiPct": nil, "callsPct": nil, "errorRatePts": nil, "cacheHitPts": nil, "speedPct": nil}
	for i, bad := range []any{nil, 5.0, "x", []any{}, map[string]any{}, map[string]any{"rows": nil}, map[string]any{"rows": "nope"},
		map[string]any{"rows": []any{nil, 3.0, map[string]any{}, map[string]any{"day": "x"}}}} {
		tr := Build(bad, Options{At: 12345})
		eq(t, tr["generatedAt"], 12345.0, i)
		eq(t, tr["series"], []any{}, i)
		eq(t, tr["models"], []any{}, i)
		for _, k := range []string{"d7", "d30"} {
			eq(t, get(tr, "comparisons", k, "current"), nullCur, i, k)
			eq(t, get(tr, "comparisons", k, "previous"), nullCur, i, k)
			eq(t, get(tr, "comparisons", k, "deltas"), nullD, i, k)
		}
	}
}

func TestSeries(t *testing.T) {
	rows := seriesRows(10, func(off, _ int) map[string]any { return mkRow(off, map[string]any{"calls": float64(10 + off)}) })
	tr := Build(map[string]any{"rows": rows}, Options{At: 99, SeriesDays: 3})
	s := tr["series"].([]any)
	eq(t, len(s), 3)
	eq(t, get(s[2], "day"), dayLabel(0))
	eq(t, get(s[2], "calls"), 10.0)
	eq(t, get(s[0], "calls"), 8.0)
	eq(t, get(s[0], "tokens"), 150.0)
	eq(t, get(s[0], "apiEquivalentUsd"), 1.0)
	eq(t, get(s[0], "errorRate"), 0.0)
	eq(t, get(s[0], "cacheHit"), 0.2)
	eq(t, get(s[0], "speedTps"), 100.0)
	eq(t, len(Build(map[string]any{"rows": rows}, Options{At: 99, SeriesDays: 100})["series"].([]any)), 10)
	eq(t, len(Build(map[string]any{"rows": rows}, Options{At: 99, SeriesDays: 0})["series"].([]any)), 0)
	eq(t, len(Build(map[string]any{"rows": rows}, Options{At: 99, SeriesDays: " 2 "})["series"].([]any)), 2)
	eq(t, len(Build(rows, Options{At: 99})["series"].([]any)), 10)
}

func TestComparisons(t *testing.T) {
	rows := seriesRows(14, func(off, _ int) map[string]any {
		if off <= -7 {
			return mkRow(off, map[string]any{"calls": 10.0, "errors": 1.0, "errorRate": 0.1,
				"tokens":           map[string]any{"in": 60.0, "out": 40.0, "cacheRead": 0.0, "cacheWrite": 0.0, "total": 100.0},
				"apiEquivalentUsd": 10.0, "cacheHit": 0.2, "speedTps": 50.0})
		}
		return mkRow(off, map[string]any{"calls": 15.0, "errors": 3.0, "errorRate": 0.2,
			"tokens":           map[string]any{"in": 90.0, "out": 60.0, "cacheRead": 0.0, "cacheWrite": 0.0, "total": 150.0},
			"apiEquivalentUsd": 15.0, "cacheHit": 0.3, "speedTps": 75.0})
	})
	tr := Build(map[string]any{"rows": rows}, Options{At: 1})
	d7 := get(tr, "comparisons", "d7")
	eq(t, get(d7, "current", "calls"), 105.0)
	eq(t, get(d7, "previous", "calls"), 70.0)
	eq(t, get(d7, "current", "tokens"), 1050.0)
	eq(t, get(d7, "previous", "tokens"), 700.0)
	eq(t, get(d7, "current", "apiEquivalentUsd"), 105.0)
	eq(t, get(d7, "current", "errorRate"), 0.2)
	eq(t, get(d7, "current", "cacheHit"), 0.3)
	eq(t, get(d7, "current", "speedTps"), 75.0)
	for _, k := range []string{"tokensPct", "apiPct", "callsPct", "speedPct"} {
		eq(t, get(d7, "deltas", k), 50.0, k)
	}
	eq(t, get(d7, "deltas", "errorRatePts"), 10.0)
	eq(t, get(d7, "deltas", "cacheHitPts"), 10.0)
	d30 := get(tr, "comparisons", "d30")
	eq(t, get(d30, "current", "calls"), 175.0)
	eq(t, get(d30, "previous", "calls"), 0.0)
	for _, k := range []string{"callsPct", "tokensPct", "apiPct", "speedPct", "errorRatePts", "cacheHitPts"} {
		eq(t, get(d30, "deltas", k), nil, k)
	}
}

func TestZeroBases(t *testing.T) {
	rows := seriesRows(14, func(off, _ int) map[string]any {
		if off <= -7 {
			r := emptyRow(off)
			r["apiEquivalentUsd"] = nil
			return r
		}
		return mkRow(off, map[string]any{"calls": 1.0, "errors": 0.0, "errorRate": 0.0,
			"tokens":           map[string]any{"in": 10.0, "out": 0.0, "cacheRead": 0.0, "cacheWrite": 0.0, "total": 10.0},
			"apiEquivalentUsd": nil, "cacheHit": 0.5, "speedTps": 120.0,
			"models": []any{map[string]any{"model": "x", "tokens": 10.0, "apiEquivalentUsd": nil, "calls": 1.0}}})
	})
	d7 := get(Build(map[string]any{"rows": rows}, Options{At: math.NaN()}), "comparisons", "d7")
	eq(t, get(d7, "previous", "calls"), 0.0)
	eq(t, get(d7, "previous", "tokens"), 0.0)
	for _, k := range []string{"apiEquivalentUsd", "errorRate", "cacheHit", "speedTps"} {
		eq(t, get(d7, "previous", k), nil, k)
	}
	eq(t, get(d7, "current", "apiEquivalentUsd"), nil)
	for _, k := range []string{"callsPct", "tokensPct", "apiPct", "errorRatePts", "cacheHitPts", "speedPct"} {
		eq(t, get(d7, "deltas", k), nil, k)
	}
	rows2 := seriesRows(14, func(off, _ int) map[string]any {
		if off <= -7 {
			return mkRow(off, map[string]any{"apiEquivalentUsd": 0.0, "tokens": map[string]any{"total": 1.0}})
		}
		return mkRow(off, map[string]any{"apiEquivalentUsd": 5.0, "tokens": map[string]any{"total": 1.0}})
	})
	eq(t, get(Build(map[string]any{"rows": rows2}, Options{At: math.NaN()}), "comparisons", "d7", "deltas", "apiPct"), nil)
}

func near(t *testing.T, a any, b float64) {
	t.Helper()
	if math.Abs(a.(float64)-b) > 1e-9 {
		t.Fatalf("%v != %v", a, b)
	}
}

func TestWeighting(t *testing.T) {
	a := mkRow(-1, map[string]any{"tokens": map[string]any{"in": 100.0, "out": 0.0, "cacheRead": 0.0, "cacheWrite": 0.0, "total": 100.0}, "cacheHit": 0.2, "speedTps": 100.0, "calls": 1.0})
	b := mkRow(0, map[string]any{"tokens": map[string]any{"in": 300.0, "out": 0.0, "cacheRead": 0.0, "cacheWrite": 0.0, "total": 300.0}, "cacheHit": 0.6, "speedTps": 200.0, "calls": 5.0})
	cur := get(Build(map[string]any{"rows": []any{a, b}}, Options{At: 1}), "comparisons", "d7", "current")
	near(t, get(cur, "cacheHit"), (0.2*100+0.6*300)/400)
	near(t, get(cur, "speedTps"), (100*100+200*300)/400.0)
	c := mkRow(-1, map[string]any{"tokens": map[string]any{"total": 0.0}, "cacheHit": 0.2, "speedTps": 100.0, "calls": 1.0})
	d := mkRow(0, map[string]any{"tokens": map[string]any{"total": 0.0}, "cacheHit": 0.6, "speedTps": 200.0, "calls": 3.0})
	cur2 := get(Build(map[string]any{"rows": []any{c, d}}, Options{At: 1}), "comparisons", "d7", "current")
	near(t, get(cur2, "cacheHit"), (0.2*1+0.6*3)/4)
	near(t, get(cur2, "speedTps"), (100*1+200*3)/4.0)
	e := mkRow(-1, map[string]any{"tokens": map[string]any{"total": 0.0}, "cacheHit": 0.2, "speedTps": 100.0, "calls": 0.0})
	f := mkRow(0, map[string]any{"tokens": map[string]any{"total": 0.0}, "cacheHit": 0.6, "speedTps": 200.0, "calls": 0.0})
	cur3 := get(Build(map[string]any{"rows": []any{e, f}}, Options{At: 1}), "comparisons", "d7", "current")
	near(t, get(cur3, "cacheHit"), 0.4)
	near(t, get(cur3, "speedTps"), 150)
}

func TestMovers(t *testing.T) {
	var curModels []any
	for i := 1; i <= 12; i++ {
		var api any
		if i%2 == 1 {
			api = float64(i)
		}
		curModels = append(curModels, map[string]any{"model": "m" + strconv.Itoa(i), "tokens": float64(i * 10), "apiEquivalentUsd": api, "calls": 1.0})
	}
	rows := seriesRows(14, func(off, _ int) map[string]any {
		switch off {
		case -7:
			return mkRow(off, map[string]any{"tokens": map[string]any{"total": 1000.0}, "models": []any{map[string]any{"model": "dropped", "tokens": 100.0, "apiEquivalentUsd": 2.0, "calls": 1.0}}})
		case 0:
			return mkRow(off, map[string]any{"tokens": map[string]any{"total": 1000.0}, "models": curModels})
		}
		return emptyRow(off)
	})
	ms := Build(map[string]any{"rows": rows}, Options{At: 1})["models"].([]any)
	eq(t, len(ms), 10)
	eq(t, get(ms[0], "model"), "m12")
	eq(t, get(ms[0], "tokens"), 120.0)
	eq(t, get(ms[0], "previousTokens"), 0.0)
	eq(t, get(ms[0], "tokenSharePct"), 12.0)
	eq(t, get(ms[0], "shareDeltaPts"), 12.0)
	eq(t, get(ms[0], "apiEquivalentUsd"), nil)
	eq(t, get(ms[1], "model"), "m11")
	eq(t, get(ms[1], "apiEquivalentUsd"), 11.0)
	eq(t, get(ms[2], "model"), "m10")
	eq(t, get(ms[2], "apiEquivalentUsd"), nil)
	for _, m := range ms {
		if get(m, "model") == "m1" {
			t.Fatal("m1 in top 10")
		}
	}
	rows2 := seriesRows(14, func(off, _ int) map[string]any {
		switch off {
		case -7:
			return mkRow(off, map[string]any{"tokens": map[string]any{"total": 200.0}, "models": []any{map[string]any{"model": "old", "tokens": 200.0, "apiEquivalentUsd": 1.0, "calls": 2.0}}})
		case 0:
			return mkRow(off, map[string]any{"tokens": map[string]any{"total": 100.0}, "models": []any{map[string]any{"model": "new", "tokens": 100.0, "apiEquivalentUsd": 1.0, "calls": 1.0}}})
		}
		return emptyRow(off)
	})
	ms2 := Build(map[string]any{"rows": rows2}, Options{At: 1})["models"].([]any)
	eq(t, len(ms2), 2)
	nu, old := ms2[0], ms2[1]
	eq(t, get(nu, "model"), "new")
	eq(t, get(nu, "tokenSharePct"), 100.0)
	eq(t, get(nu, "shareDeltaPts"), 100.0)
	eq(t, get(old, "tokens"), 0.0)
	eq(t, get(old, "previousTokens"), 200.0)
	eq(t, get(old, "tokenSharePct"), 0.0)
	eq(t, get(old, "shareDeltaPts"), -100.0)
	eq(t, get(old, "apiEquivalentUsd"), nil)
}

func TestUnsorted(t *testing.T) {
	rows := []any{mkRow(0, toks(map[string]any{"total": 50.0})), mkRow(-1, toks(map[string]any{"in": 10.0, "out": 5.0}))}
	s := Build(map[string]any{"rows": rows}, Options{At: 1, SeriesDays: 2.0})["series"].([]any)
	eq(t, get(s[0], "day"), dayLabel(-1))
	eq(t, get(s[0], "tokens"), 15.0)
	eq(t, get(s[1], "tokens"), 50.0)
}

// original JS test stats-daily: comparisons via trends use the daily rows.
func TestOverStatsDaily(t *testing.T) {
	now := float64(time.Date(2025, 6, 15, 12, 0, 0, 0, time.UTC).UnixMilli())
	const H = 3_600_000.0
	const D = 24 * H
	tz := 0.0
	st := stats.New(stats.Options{Now: func() float64 { return now }, TzOffsetMin: &tz})
	seq := 0
	use := func(ts float64) {
		seq++
		one, zero := 1.0, 0.0
		st.AddUsage(stats.Usage{Key: "d" + strconv.Itoa(seq), Ts: ts, Harness: "omp", Provider: "nim", Model: "big", Project: "p",
			Tokens: event.Tokens{In: 100, Out: 50}, ApiEquivalentUsd: &one, BilledUsd: &zero})
	}
	for i := 0; i < 7; i++ {
		use(now - float64(i+7)*D - H)
		for k := 0; k < 4; k++ {
			use(now - float64(i)*D - H - float64(k)*1000)
		}
	}
	daily := st.Daily(60.0, now)
	eq(t, len(daily["rows"].([]any)), 60)
	tr := Build(daily, Options{At: now, SeriesDays: 30.0})
	eq(t, len(tr["series"].([]any)), 30)
	eq(t, get(tr, "comparisons", "d7", "current", "calls"), 28.0)
	eq(t, get(tr, "comparisons", "d7", "previous", "calls"), 7.0)
	eq(t, get(tr, "comparisons", "d7", "deltas", "callsPct"), 300.0)
	eq(t, get(tr, "comparisons", "d7", "current", "tokens"), 28*150.0)
	eq(t, get(tr, "comparisons", "d7", "deltas", "tokensPct"), 300.0)
	eq(t, get(tr, "comparisons", "d7", "deltas", "apiPct"), 300.0)
	eq(t, get(tr, "comparisons", "d30", "previous", "calls"), 0.0)
	eq(t, get(tr, "comparisons", "d30", "deltas", "callsPct"), nil)
	if len(tr["models"].([]any)) == 0 {
		t.Fatal("no models")
	}
}
