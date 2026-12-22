package dayfeed

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"

	"kulis/internal/store"
)

const DAY = 86_400_000.0

func local(y int, m time.Month, d, h, min, s int) float64 {
	return float64(time.Date(y, m, d, h, min, s, 0, time.Local).UnixMilli())
}

var (
	dayStart = local(2026, 5, 10, 0, 0, 0)
	dayEnd   = local(2026, 5, 11, 0, 0, 0)
	t0       = local(2026, 5, 10, 10, 0, 0)
	nan      = math.NaN()
)

func session(id string, mod func(s *store.Session)) *store.Session {
	s := &store.Session{ID: id, Harness: "claude", Project: "projA", Model: "model-x", Title: "title " + id,
		StartedAt: t0 - 60_000, LastActivityAt: t0 - 60_000, Status: "running"}
	if mod != nil {
		mod(s)
	}
	return s
}

func clone(s *store.Session, mod func(s *store.Session)) *store.Session {
	c := *s
	mod(&c)
	return &c
}

func f(v float64) *float64 { return &v }

func evs(s map[string]any) []map[string]any {
	out := []map[string]any{}
	for _, e := range s["events"].([]any) {
		out = append(out, e.(map[string]any))
	}
	return out
}

func types(s map[string]any) []string {
	out := []string{}
	for _, e := range evs(s) {
		out = append(out, e["type"].(string))
	}
	return out
}

func find(s map[string]any, pred func(e map[string]any) bool) map[string]any {
	for _, e := range evs(s) {
		if pred(e) {
			return e
		}
	}
	return nil
}

func filter(s map[string]any, pred func(e map[string]any) bool) []map[string]any {
	out := []map[string]any{}
	for _, e := range evs(s) {
		if pred(e) {
			out = append(out, e)
		}
	}
	return out
}

func typ(t string) func(e map[string]any) bool {
	return func(e map[string]any) bool { return e["type"] == t }
}

func sidType(sid, t string) func(e map[string]any) bool {
	return func(e map[string]any) bool { return e["sessionId"] == sid && e["type"] == t }
}

func summary(s map[string]any) map[string]any { return s["summary"].(map[string]any) }

func eqJSON(t *testing.T, got, want any, msg string) {
	t.Helper()
	n := func(v any) any {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		var out any
		_ = json.Unmarshal(b, &out)
		return out
	}
	if g, w := n(got), n(want); !reflect.DeepEqual(g, w) {
		t.Fatalf("%s:\n got  %v\n want %v", msg, g, w)
	}
}

func TestFirstObserveSeeds(t *testing.T) {
	feed := New(Options{})
	old := session("old", func(s *store.Session) { s.StartedAt, s.LastActivityAt, s.Status = t0-3*DAY, t0-2*DAY, "finished" })
	running := session("run", func(s *store.Session) { s.StartedAt, s.LastActivityAt = t0-3_600_000, t0-1_000 })
	fin := session("fin", func(s *store.Session) {
		s.Harness, s.Project, s.Model, s.StartedAt, s.LastActivityAt, s.Status = "omp", "projB", "model-y", t0-7_200_000, t0-60_000, "finished"
		s.Attention = &store.Attention{Kind: "input", Since: t0 - 70_000}
	})
	yday := session("yday", func(s *store.Session) {
		s.StartedAt, s.LastActivityAt, s.Status = dayStart-100_000, t0-5_000, "finished"
	})
	feed.Observe([]*store.Session{old, running, fin, yday}, t0)
	snap := feed.Snapshot(t0)
	eqJSON(t, []any{snap["day"], snap["generatedAt"]}, []any{"2026-05-10", t0}, "day")
	eqJSON(t, summary(snap), map[string]any{"started": 2, "finished": 2, "waitingStarted": 0, "waitingResolved": 0, "alerts": 0, "records": 0}, "summary")
	eqJSON(t, types(snap), []string{"session_finished", "session_finished", "session_started", "session_started"}, "types")
	ids := map[any]bool{}
	for i, e := range evs(snap) {
		ids[e["id"]] = true
		if i > 0 && evs(snap)[i-1]["ts"].(float64) < e["ts"].(float64) {
			t.Fatal("not newest first")
		}
	}
	if len(ids) != 4 {
		t.Fatal("ids")
	}
	yf := find(snap, func(e map[string]any) bool { return e["sessionId"] == "yday" })
	eqJSON(t, []any{yf["type"], yf["ts"]}, []any{"session_finished", t0 - 5_000}, "yday")
	fs := find(snap, sidType("fin", "session_started"))
	eqJSON(t, []any{fs["harness"], fs["project"], fs["model"], fs["title"]}, []any{"omp", "projB", "model-y", "title fin"}, "ctx")
	if len(filter(snap, func(e map[string]any) bool { return e["sessionId"] == "fin" })) != 2 || find(snap, func(e map[string]any) bool { return e["sessionId"] == "old" }) != nil {
		t.Fatal("fin/old")
	}
}

func TestLifecycleDiffsAndClamp(t *testing.T) {
	feed := New(Options{})
	feed.Observe([]*store.Session{}, t0)
	late := session("late", func(s *store.Session) {
		s.StartedAt, s.LastActivityAt, s.Status = dayStart-500_000, dayEnd+500_000, "finished"
	})
	feed.Observe([]*store.Session{late}, t0+1_000)
	snap := feed.Snapshot(t0 + 1_000)
	eqJSON(t, types(snap), []string{"session_finished", "session_started"}, "types")
	eqJSON(t, []any{find(snap, typ("session_started"))["ts"], find(snap, typ("session_finished"))["ts"]}, []any{dayStart, dayEnd - 1}, "clamp")
	feed.Observe([]*store.Session{late}, t0+2_000)
	if len(evs(feed.Snapshot(t0+2_000))) != 2 {
		t.Fatal("re-observe added")
	}
	run := session("run2", func(s *store.Session) { s.StartedAt, s.LastActivityAt = t0-5_000, t0-5_000 })
	feed.Observe([]*store.Session{late, run}, t0+3_000)
	snap = feed.Snapshot(t0 + 3_000)
	if len(filter(snap, sidType("run2", "session_started"))) != 1 {
		t.Fatal("run2 start")
	}
	before := len(evs(snap))
	feed.Observe([]*store.Session{late, clone(run, func(s *store.Session) { s.Status, s.LastActivityAt = "finished", t0+4_000 })}, t0+4_000)
	snap = feed.Snapshot(t0 + 4_000)
	eqJSON(t, []any{len(evs(snap)), find(snap, sidType("run2", "session_finished"))["ts"], summary(snap)["finished"]}, []any{before + 1, t0 + 4_000, 2}, "finish")
}

func withAtt(s *store.Session, kind string, since float64) *store.Session {
	return clone(s, func(c *store.Session) {
		if kind == "" {
			c.Attention = nil
		} else {
			c.Attention = &store.Attention{Kind: kind, Since: since}
		}
	})
}

func TestWaitingEvents(t *testing.T) {
	feed := New(Options{})
	base := session("wait", func(s *store.Session) { s.StartedAt, s.LastActivityAt = t0-10_000, t0-10_000 })
	feed.Observe([]*store.Session{withAtt(base, "input", t0)}, t0)
	snap := feed.Snapshot(t0)
	eqJSON(t, []any{types(snap), summary(snap)["waitingStarted"]}, []any{[]string{"session_started"}, 0}, "baseline")
	feed.Observe([]*store.Session{clone(withAtt(base, "", 0), func(s *store.Session) { s.LastActivityAt = t0 + 5_000 })}, t0+5_000)
	snap = feed.Snapshot(t0 + 5_000)
	r := find(snap, typ("waiting_resolved"))
	eqJSON(t, []any{r["waitKind"], r["waitMs"], r["sessionId"], r["project"], summary(snap)["waitingResolved"]}, []any{"input", 5_000, "wait", "projA", 1}, "resolved")
	feed.Observe([]*store.Session{withAtt(base, "permission", t0+6_000)}, t0+6_000)
	snap = feed.Snapshot(t0 + 6_000)
	st := find(snap, typ("waiting_started"))
	eqJSON(t, []any{st["waitKind"], st["ts"], summary(snap)["waitingStarted"]}, []any{"permission", t0 + 6_000, 1}, "started")
	feed.Observe([]*store.Session{withAtt(base, "stalled", t0+8_000)}, t0+9_000)
	snap = feed.Snapshot(t0 + 9_000)
	res, starts := filter(snap, typ("waiting_resolved")), filter(snap, typ("waiting_started"))
	eqJSON(t, []any{len(res), len(starts), res[0]["waitKind"], res[0]["waitMs"], starts[0]["waitKind"], starts[0]["ts"]},
		[]any{2, 2, "permission", 3_000, "stalled", t0 + 8_000}, "kind change")
	feed.Observe([]*store.Session{withAtt(base, "tool-quiet", t0+9_500)}, t0+10_000)
	snap = feed.Snapshot(t0 + 10_000)
	lr := find(snap, typ("waiting_resolved"))
	eqJSON(t, []any{lr["waitKind"], lr["waitMs"], len(filter(snap, typ("waiting_started")))}, []any{"stalled", 2_000, 2}, "tool-quiet")
	other := session("fin-wait", func(s *store.Session) { s.StartedAt, s.LastActivityAt = t0-1_000, t0-1_000 })
	feed.Observe([]*store.Session{withAtt(base, "", 0), withAtt(other, "input", t0+11_000)}, t0+12_000)
	feed.Observe([]*store.Session{withAtt(base, "", 0), clone(withAtt(other, "input", t0+11_000), func(s *store.Session) {
		s.Status, s.LastActivityAt = "finished", t0+13_000
	})}, t0+13_000)
	snap = feed.Snapshot(t0 + 13_000)
	fr := find(snap, sidType("fin-wait", "waiting_resolved"))
	eqJSON(t, []any{fr["waitKind"], fr["waitMs"], find(snap, sidType("fin-wait", "session_finished")) != nil}, []any{"input", 2_000, true}, "finish resolves")
}

func TestAddAlert(t *testing.T) {
	feed := New(Options{Now: func() float64 { return t0 }})
	feed.Observe([]*store.Session{}, t0)
	feed.AddAlert(Alert{})
	feed.AddAlert(Alert{})
	feed.AddAlert(Alert{})
	ret := feed.AddAlert(Alert{Kind: "budget", Level: "warning", At: f(t0 + 1_000)})
	eqJSON(t, []any{ret["type"], ret["alertKind"]}, []any{"alert", "budget"}, "returned")
	ret["alertKind"] = "mutated"
	long := feed.AddAlert(Alert{Kind: strings.Repeat("k", 100), Level: strings.Repeat("l", 100), At: f(t0 + 2_000)})
	if len(long["alertKind"].(string)) != 40 || len(long["level"].(string)) != 20 {
		t.Fatal("clip")
	}
	feed.AddAlert(Alert{Kind: "old", Level: "info", At: f(t0 - DAY)})
	snap := feed.Snapshot(t0 + 3_000)
	eqJSON(t, []any{summary(snap)["alerts"], len(filter(snap, typ("alert")))}, []any{5, 5}, "count")
	if find(snap, func(e map[string]any) bool { return e["alertKind"] == "old" }) != nil {
		t.Fatal("old kept")
	}
	b := find(snap, func(e map[string]any) bool { return e["alertKind"] == "budget" })
	eqJSON(t, []any{b["level"], b["ts"]}, []any{"warning", t0 + 1_000}, "budget")
	d := find(snap, func(e map[string]any) bool { return e["alertKind"] == "alert" })
	if d["type"] != "alert" {
		t.Fatal("default")
	}
	if _, ok := d["level"]; ok {
		t.Fatal("empty level key present")
	}
}

func TestObserveRecords(t *testing.T) {
	feed := New(Options{})
	feed.ObserveRecords(map[string]any{
		"longestSession": map[string]any{"id": "s1", "durationMs": 1_000.0},
		"biggestCall":    map[string]any{"key": "k", "tokens": 500},
		"mostSubagents":  map[string]any{"id": "s1", "count": 2},
		"mostTokensDay":  map[string]any{"day": "2026-05-10", "tokens": 10_000},
		"peakParallel":   map[string]any{"count": 3},
		"bestCacheHit":   map[string]any{"key": "c", "rate": 0.5},
		"nightOwlHour":   2,
	}, t0)
	if summary(feed.Snapshot(t0))["records"] != 0 || len(evs(feed.Snapshot(t0))) != 0 {
		t.Fatal("baseline emitted")
	}
	feed.ObserveRecords(map[string]any{
		"longestSession": map[string]any{"durationMs": 1_000}, "biggestCall": map[string]any{"tokens": 400},
		"mostSubagents": map[string]any{"count": 2}, "mostTokensDay": map[string]any{"tokens": 9_000},
		"peakParallel": map[string]any{"count": 1}, "bestCacheHit": map[string]any{"rate": 0.5}, "nightOwlHour": 2,
	}, t0+1_000)
	if summary(feed.Snapshot(t0 + 1_000))["records"] != 0 {
		t.Fatal("no improvement emitted")
	}
	feed.ObserveRecords(map[string]any{
		"longestSession": map[string]any{"durationMs": 2_000}, "biggestCall": map[string]any{"tokens": 800},
		"mostSubagents": map[string]any{"count": 2}, "mostTokensDay": map[string]any{"tokens": 20_000},
		"peakParallel": map[string]any{"count": 3}, "bestCacheHit": map[string]any{"rate": 0.8}, "nightOwlHour": 3,
	}, t0+2_000)
	snap := feed.Snapshot(t0 + 2_000)
	by := map[string]map[string]any{}
	for _, e := range filter(snap, typ("record")) {
		by[e["recordName"].(string)] = e
		if e["ts"] != t0+2_000 {
			t.Fatal("ts")
		}
	}
	eqJSON(t, []any{summary(snap)["records"], by["longestSession"]["value"], by["biggestCall"]["value"], by["mostTokensDay"]["value"],
		by["bestCacheHit"]["value"], by["nightOwlHour"]["value"], by["mostSubagents"] == nil, by["peakParallel"] == nil},
		[]any{5, 2_000, 800, 20_000, 0.8, 3, true, true}, "improvements")
	feed.ObserveRecords(nil, t0+3_000)
	feed.ObserveRecords(map[string]any{
		"longestSession": map[string]any{"durationMs": "bad"}, "biggestCall": map[string]any{"tokens": nan},
		"peakParallel": map[string]any{"count": -5}, "bestCacheHit": map[string]any{"rate": math.Inf(1)},
	}, t0+3_000)
	feed.ObserveRecords(map[string]any{}, t0+3_000)
	if summary(feed.Snapshot(t0 + 3_000))["records"] != 5 {
		t.Fatal("malformed emitted")
	}
}

func TestRecordsNullNotSeededAndGenericNames(t *testing.T) {
	feed := New(Options{})
	feed.ObserveRecords(nil, t0)
	feed.ObserveRecords(map[string]any{"longestSession": map[string]any{"durationMs": 100}}, t0+1_000)
	if summary(feed.Snapshot(t0 + 1_000))["records"] != 0 {
		t.Fatal("seed")
	}
	feed.ObserveRecords(map[string]any{"longestSession": map[string]any{"durationMs": 200}}, t0+2_000)
	if summary(feed.Snapshot(t0 + 2_000))["records"] != 1 {
		t.Fatal("improvement")
	}
	longName := "custom_" + strings.Repeat("n", 100)
	feed.ObserveRecords(map[string]any{longName: map[string]any{"value": 5}}, t0+3_000)
	if summary(feed.Snapshot(t0 + 3_000))["records"] != 2 {
		t.Fatal("new name")
	}
	feed.ObserveRecords(map[string]any{longName: 6}, t0+4_000)
	snap := feed.Snapshot(t0 + 4_000)
	rec := find(snap, func(e map[string]any) bool {
		n, _ := e["recordName"].(string)
		return strings.HasPrefix(n, "custom_")
	})
	eqJSON(t, []any{len(rec["recordName"].(string)), rec["value"], summary(snap)["records"]}, []any{60, 6, 3}, "generic")
}

func TestSnapshotCaps(t *testing.T) {
	feed := New(Options{MaxEvents: f(500)})
	for i := 0; i < 220; i++ {
		feed.AddAlert(Alert{Kind: fmt.Sprintf("k%d", i), Level: "info", At: f(t0 + float64(i))})
	}
	snap := feed.Snapshot(t0 + 300)
	ev := evs(snap)
	eqJSON(t, []any{len(ev), ev[0]["alertKind"], ev[199]["alertKind"], summary(snap)["alerts"]}, []any{200, "k219", "k20", 220}, "cap 200")
	small := New(Options{MaxEvents: f(5)})
	for i := 0; i < 8; i++ {
		small.AddAlert(Alert{Kind: fmt.Sprintf("s%d", i), At: f(t0 + float64(i))})
	}
	ss := small.Snapshot(t0 + 50)
	se := evs(ss)
	eqJSON(t, []any{len(se), summary(ss)["alerts"], se[0]["alertKind"], se[4]["alertKind"]}, []any{5, 5, "s7", "s3"}, "maxEvents")
}

func TestClipsAndCopies(t *testing.T) {
	feed := New(Options{})
	feed.Observe([]*store.Session{session(strings.Repeat("i", 400), func(s *store.Session) {
		s.StartedAt, s.LastActivityAt = t0-1_000, t0-1_000
		s.Title, s.Project, s.Model, s.Harness = strings.Repeat("t", 400), strings.Repeat("p", 400), strings.Repeat("m", 400), strings.Repeat("h", 400)
	})}, t0)
	snap := feed.Snapshot(t0)
	e := evs(snap)[0]
	eqJSON(t, []any{len(evs(snap)), len(e["sessionId"].(string)), len(e["title"].(string)), len(e["project"].(string)), len(e["model"].(string)),
		len(e["harness"].(string))}, []any{1, 200, 120, 120, 120, 40}, "clips")
	if _, ok := e["attention"]; ok {
		t.Fatal("attention key")
	}
	e["type"] = "mutated"
	summary(snap)["started"] = 999
	s3 := feed.Snapshot(t0)
	eqJSON(t, []any{evs(s3)[0]["type"], summary(s3)["started"]}, []any{"session_started", 1}, "copies")
}

func TestDayRollover(t *testing.T) {
	clock := t0
	feed := New(Options{Now: func() float64 { return clock }})
	s1 := session("s1", func(s *store.Session) { s.StartedAt, s.LastActivityAt = t0-1_000, t0-1_000 })
	feed.Observe([]*store.Session{s1}, nan)
	eqJSON(t, []any{feed.Snapshot(nan)["day"], summary(feed.Snapshot(nan))["started"]}, []any{"2026-05-10", 1}, "day 1")
	clock = t0 + DAY
	next := t0 + DAY - 1_000
	s2 := session("s2", func(s *store.Session) { s.StartedAt, s.LastActivityAt = next, next })
	feed.Observe([]*store.Session{s1, s2}, nan)
	snap := feed.Snapshot(nan)
	eqJSON(t, []any{snap["day"], summary(snap)["started"], summary(snap)["finished"], evs(snap)[0]["sessionId"], evs(snap)[0]["type"], len(evs(snap))},
		[]any{"2026-05-11", 1, 0, "s2", "session_started", 1}, "day 2")
}

func TestMalformedSessions(t *testing.T) {
	feed := New(Options{})
	feed.Observe(nil, t0)
	feed.Observe([]*store.Session{nil, {}, {ID: ""}, {ID: "good", StartedAt: nan, LastActivityAt: nan, Status: "running"}}, t0+1_000)
	snap := feed.Snapshot(t0 + 1_000)
	// nil did not seed, so the first real list is the seeding pass: "good" has no valid start and adds nothing.
	if len(evs(snap)) != 0 {
		t.Fatalf("%v", evs(snap))
	}
	feed2 := New(Options{})
	feed2.Observe([]*store.Session{}, t0)
	feed2.Observe([]*store.Session{nil, {}, {ID: ""}, {ID: "good", StartedAt: nan, LastActivityAt: nan, Status: "running"}}, t0+1_000)
	s2 := feed2.Snapshot(t0 + 1_000)
	eqJSON(t, []any{len(evs(s2)), evs(s2)[0]["sessionId"], evs(s2)[0]["ts"]}, []any{1, "good", t0 + 1_000}, "good")
	bad := feed2.Snapshot(nan)
	if _, ok := bad["events"].([]any); !ok {
		t.Fatal("events")
	}
}

func TestSessionLRU(t *testing.T) {
	feed := New(Options{MaxSessions: f(2)})
	feed.Observe([]*store.Session{}, t0)
	mk := func(id string) *store.Session {
		return session(id, func(s *store.Session) { s.StartedAt, s.LastActivityAt = t0, t0 })
	}
	a, b, c := mk("a"), mk("b"), mk("c")
	feed.Observe([]*store.Session{a, b, c}, t0+1_000)
	feed.Observe([]*store.Session{a, b, c}, t0+2_000)
	snap := feed.Snapshot(t0 + 2_000)
	eqJSON(t, []any{len(filter(snap, sidType("a", "session_started"))), len(filter(snap, sidType("b", "session_started")))}, []any{2, 1}, "lru")
}
