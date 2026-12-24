package store

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"testing"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

var cfgStore = Config{IdleMs: 90_000, FinishMs: 300_000, GraceMs: 20_000}

func mkS() *Store { return mkAt(T0, cfgStore) }

func sessionEv(id string, o ...opt) E {
	base := []opt{h("claude"), cwd("/fake/proj"), model("m1"), provider("anthropic"), title("t"), nokey()}
	return ev(id, T0, "session", append(base, o...)...)
}
func actEv(id string, ts float64, txt string, o ...opt) E {
	return ev(id, ts, "message", append([]opt{text(txt), nokey()}, o...)...)
}
func useEv(id, k string, in, out, cr, cw int64, o ...opt) E {
	base := []opt{key(k), model("m1"), provider("anthropic"), toks(in, out, cr, cw), cost(0)}
	return ev(id, T0+1000, "usage", append(base, o...)...)
}

func TestAC6IdempotentBatch(t *testing.T) {
	s := mkS()
	batch := []E{sessionEv("a"), actEv("a", T0+10, "hi"), useEv("a", "k1", 10, 5, 0, 0, cost(0.5)), useEv("a", "k2", 1, 2, 3, 4)}
	s.Apply(batch)
	snap1, sess1 := js(t, s.Snapshot()), js(t, s.Get("a"))
	s.Apply(batch)
	eq(t, js(t, s.Snapshot()), snap1)
	eq(t, js(t, s.Get("a")), sess1)
	eq(t, s.Get("a").Tokens, Tokens{11, 7, 3, 4})
	eq(t, s.Get("a").ReportedCost, 0.5)
	eq(t, len(s.UsageRecords()), 2)
}

func TestAC6ReplacedKey(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"), useEv("a", "k", 10, 4, 0, 0, cost(1)))
	ap(s, useEv("a", "other", 100, 0, 0, 0))
	before := s.Get("a").Tokens.In
	ap(s, useEv("a", "k", 25, 4, 0, 0, cost(3)))
	eq(t, s.Get("a").Tokens.In, before+15)
	eq(t, s.Get("a").Tokens.Out, int64(4))
	eq(t, s.Get("a").ReportedCost, 3.0)
	n := 0
	for _, r := range s.UsageRecords() {
		if r.Key == "k" {
			n++
		}
	}
	eq(t, n, 1)
}

func TestAC6StreamingLastWins(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"))
	ap(s, useEv("a", "msg_1", 5, 1, 0, 0))
	ap(s, useEv("a", "msg_1", 5, 40, 0, 0))
	eq(t, s.Get("a").Tokens, Tokens{5, 40, 0, 0})
}

func TestAC6ChangedIDs(t *testing.T) {
	s := mkS()
	eq(t, fmt.Sprint(ids(ap(s, sessionEv("a"), sessionEv("b"), useEv("a", "k", 1, 0, 0, 0)))), "[a b]")
	eq(t, fmt.Sprint(ids(ap(s, useEv("b", "k2", 2, 0, 0, 0)))), "[b]")
	eq(t, len(ap(s)), 0)
	s2 := mkS()
	batch := []E{sessionEv("a"), useEv("a", "k", 1, 0, 0, 0)}
	s2.Apply(batch)
	eq(t, len(s2.Apply(batch)), 0)
}

func TestAC6AnyOrder(t *testing.T) {
	batch := []E{sessionEv("a"), sessionEv("b", parent("a", true)), useEv("a", "k1", 3, 0, 0, 0), useEv("b", "k2", 0, 9, 0, 0), useEv("a", "k3", 0, 0, 7, 0)}
	ref := mkS()
	ref.Apply(batch)
	totals := js(t, ref.Snapshot().Totals)
	r := rand.New(rand.NewSource(7))
	for i := 0; i < 20; i++ {
		s := mkS()
		sh := append(append([]E{}, batch...), batch...)
		r.Shuffle(len(sh), func(a, b int) { sh[a], sh[b] = sh[b], sh[a] })
		s.Apply(sh)
		eq(t, js(t, s.Snapshot().Totals), totals)
		eq(t, s.Get("a").Tokens, ref.Get("a").Tokens)
	}
}

func TestParentLinks(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("p"), sessionEv("c", parent("p", true)))
	eq(t, s.Get("c").ParentID, "p")
	eq(t, s.Get("c").InferredParent, true)
	eq(t, s.Get("p").ParentID, "")
	eq(t, fmt.Sprint(s.Get("p").Children), "[c]")
	ap(s, sessionEv("c", parent("p", true)))
	eq(t, fmt.Sprint(s.Get("p").Children), "[c]")

	s2 := mkS()
	ap(s2, sessionEv("c", parent("p", false)))
	eq(t, fmt.Sprint(s2.ParkedChildren("p")), "[c]")
	ap(s2, sessionEv("p"))
	eq(t, fmt.Sprint(s2.Get("p").Children), "[c]")
	eq(t, len(s2.ParkedChildren("p")), 0)
}

func TestSessionShapeAndRing(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"))
	for i := 0; i < 20; i++ {
		ap(s, actEv("a", T0+100+float64(i), fmt.Sprintf("m%d", i)))
	}
	x := s.Get("a")
	var m map[string]any
	_ = json.Unmarshal([]byte(js(t, x)), &m)
	for _, k := range []string{"id", "harness", "parentId", "inferredParent", "project", "cwd", "model", "provider", "title", "startedAt", "lastActivityAt", "status", "activity", "tokens", "reportedCost", "children", "attention"} {
		_, has := m[k]
		ok(t, has, "missing "+k)
	}
	_, hasProg := m["progress"]
	ok(t, !hasProg)
	ok(t, m["parentId"] == nil)
	eq(t, x.ID, "a")
	eq(t, x.Project, "proj")
	eq(t, len(x.Activity), 8)
	eq(t, x.Activity[7].Text, "m19")
	ok(t, x.LastActivityAt >= T0+119)
	_, hasCost := m["costUsd"]
	ok(t, !hasCost)
}

func TestListGetSnapshot(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"), sessionEv("b"))
	ok(t, s.Get("zzz") == nil)
	eq(t, len(s.List()), 2)
	eq(t, s.List()[0].ID, "a")
	eq(t, len(s.Snapshot().Sessions), 2)
	eq(t, s.Snapshot().Totals.Sessions, 2)
}

func TestUsageRecordFields(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a", model("mm"), provider("prov")), useEv("a", "k", 1, 2, 0, 0, model("mm"), provider("prov"), cost(0.25), func(e *E) { e.Ts = T0 + 5 }))
	r := s.UsageRecords()[0]
	var m map[string]any
	_ = json.Unmarshal([]byte(js(t, r)), &m)
	for _, k := range []string{"key", "sessionId", "harness", "model", "provider", "project", "ts", "tokens", "reportedCost"} {
		_, has := m[k]
		ok(t, has, "missing "+k)
	}
	eq(t, r.Key, "k")
	eq(t, r.SessionID, "a")
	eq(t, r.ReportedCost, 0.25)
	eq(t, r.Tokens.Out, int64(2))
	eq(t, r.Project, "proj")
	eq(t, s.UsageOwner("k"), "a")
	ts, has := s.UsageTs("k")
	ok(t, has && ts == T0+5)
	eq(t, s.UsageOwner("nope"), "")
}

func TestOnChange(t *testing.T) {
	s := mkS()
	n := 0
	off := s.OnChange(func(map[string]struct{}) { n++ })
	ap(s, sessionEv("a"))
	ok(t, n >= 1)
	before := n
	off()
	ap(s, sessionEv("b"))
	eq(t, n, before)
	// a panicking listener does not break the reducer
	s.OnChange(func(map[string]struct{}) { panic("x") })
	ap(s, sessionEv("c"))
	ok(t, s.Get("c") != nil)
}

func TestAC7GraceWindow(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"), actEv("a", T0, "hi"))
	hints := hintMap("a", bp(false), "")
	t1 := T0 + 100_000
	ok(t, len(finished(s.Tick(t1, hints))) == 0, "finished must wait for grace")
	ok(t, len(finished(s.Tick(t1+10_000, hints))) == 0, "still within grace")
	fin := finished(s.Tick(t1+21_000, hints))
	eq(t, len(fin), 1)
	eq(t, fin[0].ID, "a")
	eq(t, fin[0].IsRoot, true)
	eq(t, fin[0].LastActivityAt, T0)
	eq(t, s.Get("a").Status, "finished")
	eq(t, len(finished(s.Tick(t1+60_000, hints))), 0)
}

func TestAC7ActivityCancelsFinish(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"), actEv("a", T0, "hi"))
	t1 := T0 + 100_000
	s.Tick(t1, hintMap("a", bp(false), ""))
	ap(s, actEv("a", t1+5_000, "x"))
	tr := s.Tick(t1+25_000, hintMap("a", bp(true), ""))
	eq(t, len(finished(tr)), 0)
	eq(t, s.Get("a").Status, "running")
}

func TestAC7NoHintFinishes(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"), actEv("a", T0, "hi"))
	t1 := T0 + 310_000
	s.Tick(t1, map[string]Hint{})
	fin := finished(s.Tick(t1+21_000, map[string]Hint{}))
	ok(t, len(fin) == 1 && fin[0].ID == "a")
}

func TestAC7FromToIsRoot(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("p"), sessionEv("c", parent("p", false)), actEv("p", T0, "x"), actEv("c", T0, "y"))
	t1 := T0 + 400_000
	s.Tick(t1, nil)
	tr := finished(s.Tick(t1+21_000, nil))
	got := map[string]Transition{}
	for _, x := range tr {
		got[x.ID] = x
	}
	eq(t, len(got), 2)
	eq(t, got["c"].IsRoot, false)
	eq(t, got["p"].IsRoot, true)
	eq(t, got["c"].From, "idle")
}

func TestAC7FreshRunning(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"), actEv("a", T0+5_000, "x"))
	eq(t, len(s.Tick(T0+6_000, nil)), 0)
	eq(t, s.Get("a").Status, "running")
}

func TestAC7Revive(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"), actEv("a", T0, "x"))
	s.Tick(T0+400_000, nil)
	s.Tick(T0+430_000, nil)
	eq(t, s.Get("a").Status, "finished")
	ap(s, actEv("a", T0+440_000, "y"))
	s.Tick(T0+441_000, nil)
	eq(t, s.Get("a").Status, "running")
}

func TestReplayEvictedActivity(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"))
	var evs []E
	for i := 0; i < 12; i++ {
		evs = append(evs, actEv("a", T0+100, fmt.Sprintf("m%d", i), key(fmt.Sprintf("k%d", i))))
	}
	s.Apply(evs)
	before := js(t, s.Get("a").Activity)
	ch := ap(s, evs[0])
	eq(t, js(t, s.Get("a").Activity), before)
	_, has := ch["a"]
	ok(t, !has)
}

func TestMissingTsKeepsStartedAt(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"))
	ap(s, ev("a", nan, "model_change", model("m2")))
	eq(t, s.Get("a").StartedAt, T0)
	s2 := mkS()
	ap(s2, ev("b", nan, "model_change", model("m2")))
	ap(s2, sessionEv("b"))
	eq(t, s2.Get("b").StartedAt, T0)
}

func TestToolErrorIgnored(t *testing.T) {
	st := mkAt(1000, Config{})
	ap(st, ev("ghost", 500, "tool_error", func(e *E) { e.Sig = "deadbeef" }))
	ok(t, st.Get("ghost") == nil)
	ap(st, ev("a", 100, "session", cwd("/w/p")))
	before := js(t, st.List())
	ap(st, ev("a", 900, "tool_error"))
	eq(t, js(t, st.List()), before)
}

func TestPseudoSessionIgnored(t *testing.T) {
	st := mkAt(T0, Config{})
	ch := ap(st, ev(event.PseudoSession, T0, "model", h("omp"), model("x")))
	eq(t, len(st.List()), 0)
	eq(t, len(ch), 0)
}

func TestForget(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("p"), sessionEv("c", parent("p", false)), useEv("c", "u1", 5, 0, 0, 0), sessionEv("g", parent("c", false)))
	ok(t, s.Forget("c"))
	ok(t, !s.Forget("c"))
	ok(t, !s.Forget(""))
	ok(t, s.Get("c") == nil)
	eq(t, len(s.Get("p").Children), 0)
	eq(t, s.Get("g").ParentID, "")
	eq(t, s.UsageOwner("u1"), "")
	eq(t, len(s.List()), 2)
	eq(t, s.Snapshot().Totals.Tokens.In, int64(0))
}

func TestJsNum(t *testing.T) {
	for v, want := range map[float64]string{0: "0", 1.7e12: "1700000000000", 1.5: "1.5", 1e21: "1e+21", 1e-7: "1e-7", 0.000001: "0.000001", -3: "-3"} {
		eq(t, jsx.NumString(v), want)
	}
	eq(t, jsx.NumString(nan), "NaN")
}

func TestPublicKey(t *testing.T) {
	// node -e "require('crypto').createHash('sha1').update('abc').digest('base64url').slice(0,12)"
	eq(t, publicKey("abc"), "qZk-NkcGgWq6")
}

func TestUsageRecordsOrder(t *testing.T) {
	s := mkS()
	ap(s, sessionEv("a"), useEv("a", "z", 1, 0, 0, 0), useEv("a", "b", 1, 0, 0, 0), useEv("a", "m", 1, 0, 0, 0))
	ap(s, useEv("a", "z", 9, 0, 0, 0))
	var got []string
	for _, r := range s.UsageRecords() {
		got = append(got, r.Key)
	}
	eq(t, fmt.Sprint(got), "[z b m]")
}
