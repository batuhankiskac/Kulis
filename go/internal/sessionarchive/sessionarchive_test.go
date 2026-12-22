package sessionarchive

import (
	"encoding/json"
	"math"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

var NOW = float64(time.Date(2026, 1, 20, 12, 0, 0, 0, time.UTC).UnixMilli())

const D = 86_400_000.0

func eq(t *testing.T, got, want any, msg ...any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%v: got %#v, want %#v", msg, got, want)
	}
}

func fp(v float64) *float64 { return &v }

func rec(id string, startedAt float64, mod func(*Input)) Input {
	in := Input{ID: id, Harness: "claude", Model: "claude-sonnet", Project: "proj", StartedAt: startedAt,
		LastActivityAt: startedAt + 60_000, Tokens: TokenTotal(map[string]any{"input": 10.0, "out": 5.0, "cacheRead": 2.0, "cacheWrite": 1.0}),
		ApiEquivalentUsd: fp(0.25), BilledUsd: fp(0), Basis: "notional"}
	if mod != nil {
		mod(&in)
	}
	return in
}

func now() float64 { return NOW }

func lst(days, limit float64) ListOptions { return ListOptions{Days: days, At: NOW, Limit: limit} }

func field(v any, k string) any { return v.(map[string]any)[k] }

func TestUpsertDedupeAndList(t *testing.T) {
	a := New(Options{Now: now})
	eq(t, a.Upsert(rec("session-secret-1", NOW-2*D, nil)), true)
	eq(t, a.Upsert(rec("session-secret-1", NOW-2*D, func(i *Input) { i.Tokens = 99 })), true)
	eq(t, a.Upsert(rec("session-secret-2", NOW-D, nil)), true)
	eq(t, a.Count(), 2)
	rows := a.List(lst(30, 200))
	eq(t, len(rows), 2)
	eq(t, field(rows[0], "ts"), NOW-D)
	eq(t, field(rows[1], "tokens"), 99.0)
	eq(t, field(rows[1], "end"), NOW-2*D+60_000)
	eq(t, field(rows[1], "harness"), "claude")
	eq(t, field(rows[1], "basis"), "notional")
	eq(t, field(rows[1], "partial"), false)
	for _, r := range rows {
		if !hashRe.MatchString(field(r, "h").(string)) {
			t.Fatal(r)
		}
	}
	raw, _ := json.Marshal(a.ExportState())
	if strings.Contains(string(raw), "session-secret") {
		t.Fatal("raw id persisted")
	}
	rows[0].(map[string]any)["tokens"] = -1.0
	eq(t, field(a.List(lst(30, 200))[0], "tokens"), 18.0)
	eq(t, len(a.List(lst(1, 1))), 1)
	eq(t, field(a.List(lst(1, 200))[0], "ts"), NOW-D)
	eq(t, len(a.List(lst(0, 200))), 1, "days clamped to 1")
	eq(t, len(a.List(lst(400, 500))), 2)
	eq(t, len(a.List(ListOptions{Days: math.NaN(), At: NOW, Limit: math.NaN()})), 2)
}

func TestSanitize(t *testing.T) {
	a := New(Options{Now: now})
	a.Upsert(rec("s1", NOW-1000, func(i *Input) {
		i.Tokens, i.ApiEquivalentUsd, i.Basis, i.Model, i.Project, i.Harness, i.BilledUsd = 42, fp(9), "unpriced", "", "   ", strings.Repeat("x", 100), fp(-1)
	}))
	a.Upsert(rec("s2", NOW-2000, func(i *Input) {
		i.Tokens, i.ApiEquivalentUsd, i.Basis, i.Partial = TokenTotal(map[string]any{"input": 1e9, "out": "bad", "cacheRead": 3.0}), fp(1.5), "none", true
	}))
	a.Upsert(rec("s3", NOW-3000, func(i *Input) { i.ApiEquivalentUsd, i.Basis, i.BilledUsd = fp(math.NaN()), "billed", fp(2.5) }))
	a.Upsert(rec("s4", NOW-4000, func(i *Input) { i.Basis, i.ApiEquivalentUsd = "weird", fp(1) }))
	rows := a.List(lst(400, 200))
	eq(t, len(rows), 4)
	s1 := rows[0]
	eq(t, field(s1, "tokens"), 42.0)
	eq(t, field(s1, "api"), nil)
	eq(t, field(s1, "billed"), nil)
	eq(t, field(s1, "model"), nil)
	eq(t, field(s1, "project"), nil)
	eq(t, len(field(s1, "harness").(string)), 40)
	eq(t, field(rows[1], "tokens"), 1e9+3)
	eq(t, field(rows[1], "api"), nil)
	eq(t, field(rows[1], "partial"), true)
	eq(t, field(rows[2], "api"), nil)
	eq(t, field(rows[2], "billed"), 2.5)
	eq(t, field(rows[3], "basis"), nil)
	eq(t, field(rows[3], "api"), 1.0)
	eq(t, TokenTotal(42.0), 42.0)
	eq(t, TokenTotal(-1.0), 0.0)
	eq(t, TokenTotal("x"), 0.0)
}

func TestInvalidUpsert(t *testing.T) {
	a := New(Options{Now: now})
	for _, bad := range []Input{{}, {ID: "", StartedAt: NOW}, {ID: "   ", StartedAt: NOW}, {ID: "ok", StartedAt: math.NaN()}, {ID: "ok", StartedAt: math.Inf(1)}} {
		eq(t, a.Upsert(bad), false, bad)
	}
	eq(t, a.Count(), 0)
}

func TestPruning(t *testing.T) {
	kd := 10
	a := New(Options{Now: now, KeepDays: &kd, MaxPerDay: 2, MaxSessions: 3})
	a.Upsert(rec("old", NOW-11*D, nil))
	eq(t, a.Count(), 0)
	b := time.UnixMilli(int64(NOW)).In(time.Local)
	dayStart := float64(time.Date(b.Year(), b.Month(), b.Day(), 1, 0, 0, 0, time.Local).UnixMilli())
	a.Upsert(rec("d1", dayStart+1000, nil))
	a.Upsert(rec("d2", dayStart+2000, nil))
	a.Upsert(rec("d3", dayStart+3000, nil))
	eq(t, a.Count(), 2)
	var ts []float64
	for _, r := range a.List(lst(400, 200)) {
		ts = append(ts, field(r, "ts").(float64))
	}
	eq(t, ts, []float64{dayStart + 3000, dayStart + 2000})
	kd2 := 400
	c := New(Options{Now: now, KeepDays: &kd2, MaxPerDay: 80, MaxSessions: 3})
	for n := 0; n < 6; n++ {
		c.Upsert(rec("s"+strconv.Itoa(n), NOW-float64(6-n)*D, nil))
	}
	eq(t, c.Count(), 3)
	ts = nil
	for _, r := range c.List(lst(400, 200)) {
		ts = append(ts, field(r, "ts").(float64))
	}
	eq(t, ts, []float64{NOW - D, NOW - 2*D, NOW - 3*D})
}

func decode(s string) any {
	var v any
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		panic(err)
	}
	return v
}

func TestStateRoundTrip(t *testing.T) {
	kd := 400
	a := New(Options{Now: now, MaxSessions: 5, MaxPerDay: 3, KeepDays: &kd})
	for n := 0; n < 4; n++ {
		a.Upsert(rec("id-"+strconv.Itoa(n), NOW-float64(n)*D, func(i *Input) { i.Model = "m" + strconv.Itoa(n); i.ProjectKey = "proj#abcdef" }))
	}
	b, _ := json.Marshal(a.ExportState())
	state := decode(string(b))
	eq(t, len(state.([]any)), 4)
	eq(t, field(state.([]any)[0], "projectKey"), "proj#abcdef")
	if _, ok := a.List(lst(400, 200))[0].(map[string]any)["projectKey"]; ok {
		t.Fatal("projectKey in list")
	}
	c := New(Options{Now: now, MaxSessions: 5, MaxPerDay: 3, KeepDays: &kd})
	c.LoadState(state)
	eq(t, c.Count(), 4)
	eq(t, c.List(lst(400, 200)), a.List(lst(400, 200)))
	// Unencoded export loads too.
	c.LoadState(a.ExportState())
	eq(t, c.Count(), 4)

	h := New(Options{Now: now, MaxSessions: 2, MaxPerDay: 10})
	h.LoadState(nil)
	eq(t, h.Count(), 0)
	h.LoadState([]any{nil, 5.0, "x", map[string]any{"h": "ZZZZZZZZZZZZ", "ts": NOW}, map[string]any{"h": "abcdef012345", "ts": math.NaN()}})
	eq(t, h.Count(), 0)
}

func TestHostileLoad(t *testing.T) {
	h := New(Options{Now: now, MaxSessions: 2, MaxPerDay: 10})
	h.LoadState([]any{
		map[string]any{"h": "abcdef012345", "ts": NOW, "end": "bad", "harness": 7.0, "model": strings.Repeat("m", 300), "project": 3.0, "tokens": -1.0, "api": -2.0, "billed": "x", "basis": "billed", "partial": "yes"},
		map[string]any{"h": "abcdef012346", "ts": NOW - 10, "end": NOW - 5, "harness": "omp", "model": "m", "project": "p", "tokens": 5.0, "api": 1.0, "billed": 0.0, "basis": "billed", "partial": true},
		map[string]any{"h": "abcdef012347", "ts": NOW - 20, "harness": "omp", "model": "m", "project": "p", "tokens": 5.0, "api": 1.0, "billed": 0.0, "basis": "billed", "partial": false},
		map[string]any{"h": "abcdef012345", "ts": NOW - 30, "harness": "x", "model": "m", "project": "p", "tokens": 5.0, "api": 1.0, "billed": 0.0, "basis": "billed", "partial": false},
	})
	eq(t, h.Count(), 2)
	r := h.List(lst(400, 200))[0]
	eq(t, field(r, "h"), "abcdef012345")
	eq(t, field(r, "end"), NOW)
	eq(t, len(field(r, "model").(string)), 120)
	eq(t, field(r, "harness"), nil)
	eq(t, field(r, "project"), nil)
	eq(t, field(r, "tokens"), 0.0)
	eq(t, field(r, "api"), nil)
	eq(t, field(r, "billed"), nil)
	eq(t, field(r, "partial"), false)
	eq(t, field(r, "basis"), "billed")
	d := New(Options{Now: now, MaxSessions: 10, MaxPerDay: 1})
	d.LoadState([]any{map[string]any{"h": "111111111111", "ts": NOW - 1000, "tokens": 1.0}, map[string]any{"h": "222222222222", "ts": NOW - 500, "tokens": 1.0}})
	eq(t, d.Count(), 1)
	eq(t, field(d.List(lst(400, 200))[0], "h"), "222222222222")
}

func TestForgetAndHash(t *testing.T) {
	a := New(Options{Now: now})
	a.Upsert(rec("abc", NOW, nil))
	// sha1("abc") starts with a9993e364706 (Node: createHash('sha1').update('abc').digest('hex').slice(0, 12)).
	eq(t, field(a.ExportState()[0], "h"), "a9993e364706")
	eq(t, a.Forget("  abc "), true)
	eq(t, a.Forget("abc"), false)
	eq(t, a.Forget(""), false)
	eq(t, a.Count(), 0)
}
