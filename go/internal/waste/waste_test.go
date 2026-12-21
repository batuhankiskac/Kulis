package waste

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"kulis/internal/event"
)

func dayAt(off, hour int) float64 {
	return float64(time.Date(2025, 6, 15+off, hour, 0, 0, 0, time.Local).UnixMilli())
}

var NOW = dayAt(0, 18)
var seq = 0

func f(v float64) *float64 { return &v }
func i(v int) *int         { return &v }

func obs(mod func(o *Obs)) Obs {
	seq++
	o := Obs{Key: fmt.Sprintf("w%d", seq), Sid: "s1", Ts: NOW - 60_000, Harness: "claude", Model: "sonnet", Provider: "anthropic",
		Project: "proj", Tokens: &event.Tokens{In: 100, Out: 20, CacheRead: 5, CacheWrite: 1}, ApiEquivalentUsd: f(1), Basis: "notional"}
	if mod != nil {
		mod(&o)
	}
	return o
}

func in(n int64) *event.Tokens { return &event.Tokens{In: n} }

func norm(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	_ = json.Unmarshal(b, &out)
	return out
}

func eqJSON(t *testing.T, got, want any, msg string) {
	t.Helper()
	if g, w := norm(t, got), norm(t, want); !reflect.DeepEqual(g, w) {
		t.Fatalf("%s:\n got  %v\n want %v", msg, g, w)
	}
}

func win(s map[string]any, k string) map[string]any {
	return s["windows"].(map[string]any)[k].(map[string]any)
}

func stuck(s map[string]any) map[string]any { return s["stuck"].(map[string]any) }

func TestEmptyAndMalformed(t *testing.T) {
	w := New(Options{Now: func() float64 { return NOW }})
	w.Observe(Obs{})
	w.Observe(Obs{Ts: math.NaN()})
	s := w.Snapshot(math.NaN())
	eqJSON(t, s["generatedAt"], NOW, "generatedAt")
	empty := map[string]any{"failedCalls": 0, "failedTokens": 0, "failedApiUsd": nil, "failedBilledUsd": nil, "failedPartial": false,
		"retryCalls": 0, "retryTokens": 0, "retryApiUsd": nil, "stuckCalls": 0, "stuckTokens": 0, "stuckApiUsd": nil, "categories": []any{}}
	for _, k := range []string{"today", "d7", "d30"} {
		eqJSON(t, win(s, k), empty, k)
	}
	eqJSON(t, s["rows"], map[string]any{"byHarness": []any{}, "byModel": []any{}, "byProject": []any{}}, "rows")
	eqJSON(t, s["stuck"], map[string]any{"active": 0, "reasons": map[string]any{"repeat": 0, "error": 0, "burn": 0}, "sessions": []any{}}, "stuck")
	w.Observe(Obs{Ts: NOW, StopReason: "error"})
	a := win(w.Snapshot(NOW), "today")
	eqJSON(t, []any{a["failedCalls"], a["failedTokens"], a["failedPartial"]}, []any{1, 0, true}, "after")
}

func TestCategories(t *testing.T) {
	w := New(Options{Now: func() float64 { return NOW }})
	w.Observe(obs(func(o *Obs) {
		o.Ts, o.ErrorStatus, o.ErrorText, o.Tokens, o.ApiEquivalentUsd, o.BilledUsd = NOW-6000, i(429), "too many requests", in(100), f(1), f(0.4)
	}))
	w.Observe(obs(func(o *Obs) {
		o.Ts, o.ErrorStatus, o.ErrorText, o.Tokens, o.ApiEquivalentUsd = NOW-5000, i(503), "<html>down</html>", in(50), nil
	}))
	w.Observe(obs(func(o *Obs) {
		o.Ts, o.StopReason, o.ErrorStatus, o.Tokens, o.ApiEquivalentUsd, o.BilledUsd = NOW-4000, "error", i(401), in(10), f(0), f(0)
	}))
	w.Observe(obs(func(o *Obs) {
		o.Ts, o.StopReason, o.ErrorText, o.Tokens, o.ApiEquivalentUsd = NOW-3000, "error", "request timed out", in(20), f(2)
	}))
	w.Observe(obs(func(o *Obs) {
		o.Ts, o.StopReason, o.ErrorText, o.Tokens, o.ApiEquivalentUsd = NOW-2000, "error", "read ECONNRESET", in(30), f(3)
	}))
	w.Observe(obs(func(o *Obs) {
		o.Ts, o.StopReason, o.ErrorText, o.Tokens, o.ApiEquivalentUsd = NOW-1000, "error", "something odd", in(40), f(4)
	}))
	w.Observe(obs(func(o *Obs) {
		o.Ts, o.ErrorStatus, o.StopReason, o.Tokens, o.ApiEquivalentUsd = NOW-900, i(0), "stop", in(1000), f(10)
	}))
	wn := win(w.Snapshot(NOW), "today")
	eqJSON(t, []any{wn["failedCalls"], wn["failedTokens"], wn["failedApiUsd"], wn["failedBilledUsd"], wn["failedPartial"]},
		[]any{6, 250, 10, 0.4, true}, "window")
	eqJSON(t, wn["categories"], []any{
		map[string]any{"kind": "rate_limit", "calls": 1, "tokens": 100, "apiUsd": 1},
		map[string]any{"kind": "server", "calls": 1, "tokens": 50, "apiUsd": nil},
		map[string]any{"kind": "other", "calls": 1, "tokens": 40, "apiUsd": 4},
		map[string]any{"kind": "network", "calls": 1, "tokens": 30, "apiUsd": 3},
		map[string]any{"kind": "timeout", "calls": 1, "tokens": 20, "apiUsd": 2},
		map[string]any{"kind": "auth", "calls": 1, "tokens": 10, "apiUsd": 0},
	}, "categories")
}

func TestUnpriced(t *testing.T) {
	u := New(Options{Now: func() float64 { return NOW }})
	u.Observe(obs(func(o *Obs) { o.Ts, o.ErrorStatus, o.ApiEquivalentUsd = NOW-1000, i(500), nil }))
	w1 := win(u.Snapshot(NOW), "today")
	eqJSON(t, []any{w1["failedCalls"], w1["failedTokens"], w1["failedApiUsd"], w1["failedBilledUsd"], w1["failedPartial"],
		w1["categories"].([]any)[0].(map[string]any)["apiUsd"]}, []any{1, 126, nil, nil, true, nil}, "unpriced")
	p := New(Options{Now: func() float64 { return NOW }})
	p.Observe(obs(func(o *Obs) { o.Ts, o.ErrorStatus, o.ApiEquivalentUsd, o.BilledUsd = NOW-1000, i(500), f(0), f(0) }))
	w2 := win(p.Snapshot(NOW), "today")
	eqJSON(t, []any{w2["failedApiUsd"], w2["failedBilledUsd"], w2["failedPartial"]}, []any{0, 0, false}, "priced zero")
	b := New(Options{Now: func() float64 { return NOW }})
	b.Observe(obs(func(o *Obs) { o.Ts, o.ErrorStatus, o.Basis, o.ApiEquivalentUsd = NOW-1000, i(500), "unpriced", f(5) }))
	eqJSON(t, win(b.Snapshot(NOW), "today")["failedApiUsd"], nil, "basis unpriced")
}

func TestRetryWindow(t *testing.T) {
	w := New(Options{Now: func() float64 { return NOW }, RetryWindowMs: f(60_000)})
	t0 := NOW - 600_000
	add := func(key, sid string, ts float64, status int, tok int64, api *float64) {
		w.Observe(obs(func(o *Obs) {
			o.Key, o.Sid, o.Ts, o.Tokens, o.ApiEquivalentUsd = key, sid, ts, in(tok), api
			if status != 0 {
				o.ErrorStatus = i(status)
			}
		}))
	}
	add("r1", "s1", t0, 500, 10, f(1))
	add("r2", "s1", t0+60_000, 0, 20, nil)
	add("r3", "s1", t0+70_000, 500, 30, f(2))
	add("r4", "s1", t0+130_001, 0, 40, f(3))
	add("r5", "s1", t0+180_001, 500, 50, f(2))
	add("r6", "s1", t0+210_001, 0, 6, f(0.5))
	add("r7", "s2", t0, 500, 5, f(1))
	add("r8", "s2", t0+1000, 0, 7, f(1))
	add("r9", "s3", t0, 0, 9, f(1))
	wn := win(w.Snapshot(NOW), "d7")
	eqJSON(t, []any{wn["retryCalls"], wn["retryTokens"], wn["retryApiUsd"], wn["failedCalls"]}, []any{3, 33, 1.5, 4}, "retries")
}

func sessIDs(s map[string]any) []string {
	out := []string{}
	for _, x := range stuck(s)["sessions"].([]any) {
		out = append(out, x.(map[string]any)["id"].(string))
	}
	return out
}

func TestStuck(t *testing.T) {
	w := New(Options{Now: func() float64 { return NOW }})
	a, b, c, d, e := NOW-5000, NOW-4000, NOW-3000, NOW-2000, NOW-1000
	add := func(key, sid string, ts float64, reason string, tok int64, api *float64, cost *float64) {
		w.Observe(obs(func(o *Obs) {
			o.Key, o.Sid, o.Ts, o.Tokens, o.ApiEquivalentUsd, o.Cost = key, sid, ts, in(tok), api, cost
			if reason != "" {
				o.Stuck = &Stuck{Reason: reason}
			}
		}))
	}
	add("k1", "s1", a, "repeat", 10, f(1), nil)
	s := w.Snapshot(NOW)
	eqJSON(t, stuck(s), map[string]any{"active": 1, "reasons": map[string]any{"repeat": 1, "error": 0, "burn": 0},
		"sessions": []any{map[string]any{"id": "s1", "reason": "repeat", "since": a, "cost": nil}}}, "first")
	eqJSON(t, win(s, "today")["stuckCalls"], 1, "calls")
	add("k2", "s1", b, "repeat", 20, nil, nil)
	s = w.Snapshot(NOW)
	ts := win(s, "today")
	eqJSON(t, []any{stuck(s)["active"], ts["stuckCalls"], ts["stuckTokens"], ts["stuckApiUsd"]}, []any{1, 2, 30, 1}, "same reason")
	eqJSON(t, stuck(s)["sessions"].([]any)[0].(map[string]any)["since"], a, "since kept")
	add("k3", "s2", c, "burn", 5, f(2), nil)
	s = w.Snapshot(NOW)
	eqJSON(t, stuck(s)["reasons"], map[string]any{"repeat": 1, "error": 0, "burn": 1}, "two")
	eqJSON(t, sessIDs(s), []string{"s2", "s1"}, "order")
	add("k4", "s1", d, "error", 1, f(3), nil)
	s = w.Snapshot(NOW)
	eqJSON(t, stuck(s)["reasons"], map[string]any{"repeat": 0, "error": 1, "burn": 1}, "change")
	for _, x := range stuck(s)["sessions"].([]any) {
		if m := x.(map[string]any); m["id"] == "s1" && (m["reason"] != "error" || m["since"] != d) {
			t.Fatal("reason change")
		}
	}
	add("k5", "s2", e, "burn", 0, nil, f(7.5))
	s = w.Snapshot(NOW)
	for _, x := range stuck(s)["sessions"].([]any) {
		if m := x.(map[string]any); m["id"] == "s2" && m["cost"] != 7.5 {
			t.Fatal("cost")
		}
	}
	eqJSON(t, []any{win(s, "today")["stuckCalls"], win(s, "today")["stuckApiUsd"]}, []any{5, 6}, "five")
	add("k6", "s1", e+100, "", 1, f(1), nil)
	s = w.Snapshot(NOW)
	eqJSON(t, []any{stuck(s)["active"], stuck(s)["reasons"], sessIDs(s), win(s, "today")["stuckCalls"]},
		[]any{1, map[string]any{"repeat": 0, "error": 0, "burn": 1}, []string{"s2"}, 5}, "cleared")
	add("k7", "s9", e+200, "weird", 100, f(1), nil)
	s = w.Snapshot(NOW)
	eqJSON(t, []any{stuck(s)["active"], win(s, "today")["stuckCalls"], win(s, "today")["stuckTokens"]}, []any{1, 5, 36}, "weird")
	u := New(Options{Now: func() float64 { return NOW }})
	u.Observe(obs(func(o *Obs) { o.Ts, o.Stuck, o.ApiEquivalentUsd = NOW-1000, &Stuck{Reason: "repeat"}, nil }))
	us := u.Snapshot(NOW)
	eqJSON(t, []any{win(us, "today")["stuckCalls"], win(us, "today")["stuckApiUsd"], stuck(us)["active"]}, []any{1, nil, 1}, "unpriced stuck")
}

func TestLocalDayWindows(t *testing.T) {
	w := New(Options{Now: func() float64 { return NOW }})
	for _, off := range []int{0, -1, -6, -7, -29, -30, 1} {
		w.Observe(obs(func(o *Obs) {
			o.Ts, o.ErrorStatus, o.Tokens, o.Harness, o.Model, o.Project = dayAt(off, 12), i(500), in(10), "omp", "m", "p"
		}))
	}
	s := w.Snapshot(NOW)
	eqJSON(t, []any{win(s, "today")["failedCalls"], win(s, "d7")["failedCalls"], win(s, "d30")["failedCalls"], win(s, "d30")["failedTokens"]},
		[]any{1, 3, 5, 50}, "windows")
	bh := s["rows"].(map[string]any)["byHarness"].([]any)
	if len(bh) != 1 || bh[0].(map[string]any)["name"] != "omp" || bh[0].(map[string]any)["totalCalls"] != 5 {
		t.Fatal("rows")
	}
	s2 := w.Snapshot(dayAt(31, 12))
	eqJSON(t, []any{win(s2, "today")["failedCalls"], win(s2, "d7")["failedCalls"], win(s2, "d30")["failedCalls"]}, []any{0, 0, 0}, "later")
	eqJSON(t, s2["rows"], map[string]any{"byHarness": []any{}, "byModel": []any{}, "byProject": []any{}}, "later rows")
}

func TestCaps(t *testing.T) {
	w := New(Options{Now: func() float64 { return NOW }, MaxRows: 3})
	for n := 0; n < 5; n++ {
		w.Observe(obs(func(o *Obs) {
			o.Key, o.Ts, o.ErrorStatus, o.Tokens = fmt.Sprintf("cap%d", n), NOW-5000+float64(n), i(500), in(10)
		}))
	}
	eqJSON(t, []any{win(w.Snapshot(NOW), "today")["failedCalls"], win(w.Snapshot(NOW), "today")["failedTokens"]}, []any{3, 30}, "rows cap")
	ss := New(Options{Now: func() float64 { return NOW }, MaxSessions: 2})
	for _, sid := range []string{"s1", "s2", "s3"} {
		ss.Observe(obs(func(o *Obs) { o.Key, o.Sid, o.Ts, o.Stuck = "sess-"+sid, sid, NOW-1000, &Stuck{Reason: "repeat"} }))
	}
	snap := ss.Snapshot(NOW)
	got := sessIDs(snap)
	sort.Strings(got)
	eqJSON(t, []any{stuck(snap)["active"], got}, []any{2, []string{"s2", "s3"}}, "sessions cap")
	many := New(Options{Now: func() float64 { return NOW }})
	for n := 0; n < 60; n++ {
		many.Observe(obs(func(o *Obs) {
			o.Key, o.Ts, o.Model, o.ErrorStatus, o.Tokens = fmt.Sprintf("m%d", n), NOW-1000, fmt.Sprintf("model-%d", n), i(500), in(int64(n+1))
		}))
	}
	bm := many.Snapshot(NOW)["rows"].(map[string]any)["byModel"].([]any)
	if len(bm) != 50 || bm[0].(map[string]any)["name"] != "model-59" || bm[0].(map[string]any)["failedCalls"] != 1 {
		t.Fatal("entity cap")
	}
	cl := New(Options{Now: func() float64 { return NOW }})
	cl.Observe(obs(func(o *Obs) {
		o.Key, o.Ts, o.Harness, o.Model, o.Project, o.ErrorStatus = "clip", NOW-1000, strings.Repeat("h", 200), strings.Repeat("m", 200), strings.Repeat("p", 200), i(500)
	}))
	rows := cl.Snapshot(NOW)["rows"].(map[string]any)
	for _, k := range []string{"byHarness", "byModel", "byProject"} {
		if len(rows[k].([]any)[0].(map[string]any)["name"].(string)) != 120 {
			t.Fatal("clip", k)
		}
	}
}

func TestDedupeAndEntityRows(t *testing.T) {
	w := New(Options{Now: func() float64 { return NOW }})
	w.Observe(obs(func(o *Obs) {
		o.Key, o.Sid, o.Ts, o.ErrorStatus, o.Model, o.Tokens, o.ApiEquivalentUsd = "dup", "s-dup", NOW-3000, i(500), "a", in(10), f(2)
	}))
	w.Observe(obs(func(o *Obs) {
		o.Key, o.Sid, o.Ts, o.ErrorStatus, o.Model, o.Tokens, o.ApiEquivalentUsd = "dup", "s-dup", NOW-2000, i(429), "a", in(999), f(100)
	}))
	w.Observe(obs(func(o *Obs) {
		o.Key, o.Sid, o.Ts, o.ErrorStatus, o.Model, o.Tokens, o.ApiEquivalentUsd = "", "s-u1", NOW-1000, i(500), "a", in(5), nil
	}))
	w.Observe(obs(func(o *Obs) {
		o.Key, o.Sid, o.Ts, o.Model, o.Tokens, o.ApiEquivalentUsd = "", "s-u2", NOW-900, "a", in(7), f(1)
	}))
	w.Observe(obs(func(o *Obs) {
		o.Key, o.Sid, o.Ts, o.ErrorStatus, o.Model, o.Tokens, o.ApiEquivalentUsd = "b", "s-b", NOW-800, i(500), "b", in(20), nil
	}))
	s := w.Snapshot(NOW)
	tw := win(s, "today")
	eqJSON(t, []any{tw["failedCalls"], tw["failedTokens"], tw["failedApiUsd"], tw["failedPartial"]}, []any{3, 35, 2, true}, "window")
	eqJSON(t, s["rows"].(map[string]any)["byModel"], []any{
		map[string]any{"name": "a", "failedCalls": 2, "failedTokens": 15, "failedApiUsd": 2, "failedPartial": true, "retryCalls": 0,
			"retryApiUsd": nil, "stuckCalls": 0, "stuckApiUsd": nil, "totalCalls": 3},
		map[string]any{"name": "b", "failedCalls": 1, "failedTokens": 20, "failedApiUsd": nil, "failedPartial": true, "retryCalls": 0,
			"retryApiUsd": nil, "stuckCalls": 0, "stuckApiUsd": nil, "totalCalls": 1},
	}, "byModel")
	w.ForgetSession("s-dup")
	if win(w.Snapshot(NOW), "today")["failedCalls"] != 2 {
		t.Fatal("forget")
	}
}
