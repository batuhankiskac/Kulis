package store

import (
	"fmt"
	"math"
	"sort"
	"strings"
	"testing"
	"time"

	"kulis/internal/jsx"
)

// Store/liveness cases from the original JS tests bughunt-r1-server, bughunt-r2-core, bughunt-r3-core, bughunt-r5-core,
// bughunt-r25, review-fixes, review-round2 and open-findings.

func TestS1OneFinishPerLastActivity(t *testing.T) {
	tt := 1_000_000.0
	st := New(Options{Now: func() float64 { return tt }})
	ap(st, ev("a", tt, "message", role("assistant"), text("hi"), key("k1")))
	var all []Transition
	live := hintMap("a", bp(true), "")
	all = append(all, st.Tick(tt+1000, live)...)
	all = append(all, st.Tick(tt+400_000, live)...)
	dead := hintMap("a", bp(false), "")
	all = append(all, st.Tick(tt+410_000, dead)...)
	all = append(all, st.Tick(tt+440_000, dead)...)
	eq(t, len(finished(all)), 1)
}

func TestC1EmptyToolNameKeepsBatch(t *testing.T) {
	st := mkAt(1e12, Config{})
	ap(st, ev("s1", 1e12, "message", role("user"), text("hi")), ev("s1", 1e12+1, "tool", tool("", "")), ev("s2", 1e12+2, "message", role("user"), text("later")))
	ok(t, st.Get("s2") != nil)
	eq(t, st.Detail("s1").PendingTool.Name, "tool")
}

func TestX4FarFutureClamped(t *testing.T) {
	tt := 1.7e12
	st := New(Options{Now: func() float64 { return tt }})
	ap(st, ev("F", 32503680000000, "message", role("user"), text("x"), key("f")))
	ok(t, st.Get("F").LastActivityAt <= tt+10*60_000)
	// a replay of the same far stamp gets the same clamp value
	tt += 1000
	before := st.Get("F").LastActivityAt
	eq(t, st.ClampTs(32503680000000, "F"), before)
	eq(t, len(ap(st, ev("F", 32503680000000, "message", role("user"), text("x"), key("f")))), 0)
	tt += 3 * 3600e3
	st.Tick(nan, nil)
	ok(t, st.Get("F").Status != "running")
	st2 := mkAt(1.7e12, Config{})
	ap(st2, ev("G", 1.7e12+60_000, "message", role("user"), text("x"), key("g")))
	eq(t, st2.Get("G").LastActivityAt, 1.7e12+60_000)
}

func TestX2OpaqueKeys(t *testing.T) {
	st := mkAt(1.7e12, Config{})
	e := func(k string) E { return ev("A", 1.7e12, "tool", tool("Read", "a.js"), key(k)) }
	ap(st, e("/home/secret/file.jsonl:10"), e("/home/secret/file.jsonl:20"))
	tl := st.Detail("A").Timeline
	act := st.Get("A").Activity
	eq(t, len(tl), 2)
	ok(t, tl[0].Key != tl[1].Key)
	for i := range tl {
		eq(t, act[i].Key, tl[i].Key)
		ok(t, !strings.Contains(tl[i].Key, "secret") && !strings.Contains(tl[i].Key, "/"))
	}
}

func TestR8_02ReplayedOlderEndTurn(t *testing.T) {
	T := 1e12
	st := mkAt(T+1000, Config{})
	ap(st, ev("S", T, "message", text("a"), stop("end_turn"), key("k1")), ev("S", T+100, "message", role("user"), text("go"), key("k2")))
	st.Tick(T+200, nil)
	ap(st, ev("S", T, "message", text("a"), stop("end_turn"), key("k1")))
	st.Tick(T+300, nil)
	ok(t, attKind(st.Get("S")) != "input")
	ok(t, st.Get("S").Status != "waiting")
}

func TestR14_03MutualParents(t *testing.T) {
	T := 1_800_000_000_000.0
	tt := T
	st := New(Options{Now: func() float64 { return tt }})
	ap(st, ev("A", T, "message", text("x"), parent("B", false), nokey()), ev("B", T, "message", text("x"), parent("A", false), nokey()))
	for i := 0; i < 6*720; i++ {
		tt += 5000
		st.Tick(tt, nil)
	}
	ok(t, st.Get("A").Status != "running" && st.Get("B").Status != "running")
}

func spw(sid, hn string, ts float64, k, spawned string, o ...opt) E {
	return ev(sid, ts, "spawn", append([]opt{h(hn), key(k), spawnOf(spawned)}, o...)...)
}
func mm(sid, hn string, ts float64, k string, o ...opt) E {
	return ev(sid, ts, "message", append([]opt{h(hn), key(k), text("x")}, o...)...)
}

func TestR20_01AdoptionOrder(t *testing.T) {
	T := 1_700_000_000_000.0
	sp := func(ts float64, k string) E { return spw("P", "claude", ts, k, "omp", cwd("/w")) }
	ses := func(id string, ts float64) E { return mm(id, "omp", ts, id+jsx.NumString(ts), cwd("/w")) }
	for _, order := range [][]string{{"Y", "X"}, {"X", "Y"}} {
		st := mkAt(T+60000, Config{})
		ap(st, sp(T, "s1"), sp(T+4000, "s2"))
		for _, id := range order {
			if id == "X" {
				ap(st, ses("X", T+5000))
			} else {
				ap(st, ses("Y", T+1000))
			}
		}
		eq(t, st.Get("X").ParentID, "P")
		eq(t, st.Get("Y").ParentID, "P")
		c := append([]string{}, st.Get("P").Children...)
		sort.Strings(c)
		eq(t, fmt.Sprint(c), "[X Y]")
	}
	for _, order := range [][]string{{"Y", "X"}, {"X", "Y"}} {
		st := mkAt(T+60000, Config{})
		ap(st, sp(T, "s1"))
		for _, id := range order {
			if id == "X" {
				ap(st, ses("X", T+5000))
			} else {
				ap(st, ses("Y", T+1000))
			}
		}
		eq(t, st.Get("Y").ParentID, "P")
		eq(t, st.Get("X").ParentID, "")
		eq(t, fmt.Sprint(st.Get("P").Children), "[Y]")
	}
}

func TestR20_02DoneCallsBounded(t *testing.T) {
	st := mkAt(1_700_000_100_000, Config{})
	var evs []E
	for i := 0; i < doneCallsMax+50; i++ {
		evs = append(evs, ev("A", 1_700_000_000_000+float64(i), "progress", key(fmt.Sprintf("A:r%d", i)), call(fmt.Sprintf("c%d", i))))
	}
	st.Apply(evs)
	ok(t, st.Get("A") != nil)
	eq(t, st.meta["A"].doneCalls.Len(), doneCallsMax)
}

func TestR21_02ReMatchOnEarlierStart(t *testing.T) {
	T := 1_700_000_000_000.0
	run := func(order string) string {
		st := mkAt(T+600000, Config{})
		ap(st, mm("P", "claude", T-5000, "Pm", cwd("/w")), spw("P", "claude", T+15000, "h", "omp"))
		evs := map[byte]E{'a': mm("C", "omp", T+8000, "Ca", cwd("/w")), 'b': mm("C", "omp", T+107000, "Cb", cwd("/w"))}
		for i := 0; i < len(order); i++ {
			ap(st, evs[order[i]])
		}
		return st.Get("C").ParentID
	}
	eq(t, run("ba"), run("ab"))
}

func TestR21_03NoCycleClaimedChild(t *testing.T) {
	T := 1_700_000_000_000.0
	st := mkAt(T+60000, Config{})
	ap(st, mm("P1", "claude", T-5000, "P1m", cwd("/w")))
	ap(st, spw("P1", "claude", T+2000, "h1", "omp"))
	ap(st, mm("X", "omp", T+1500, "Xm", cwd("/w")))
	ap(st, mm("Y", "claude", T+1550, "Ym", cwd("/w"), parent("X", false)))
	c := ap(st, spw("Y", "claude", T+1600, "h2", "omp"))
	eq(t, st.Get("X").ParentID, "P1")
	_ = c
}

func res(st *Store, idl ...string) string {
	var out []string
	for _, id := range idl {
		p := st.Get(id).ParentID
		if p == "" {
			p = "null"
		}
		out = append(out, id+":"+p)
	}
	return strings.Join(out, " ")
}

func TestR22_02NoMutualCycle(t *testing.T) {
	T := 1_700_000_000_000.0
	evs := []E{mm("A", "omp", T+1000, "Am", cwd("/w")), spw("A", "omp", T+1400, "h1", "omp"), mm("B", "omp", T+1500, "Bm", cwd("/w")),
		spw("B", "omp", T+1600, "h2", "omp"), mm("C", "omp", T+1700, "Cm", cwd("/w"))}
	a := mkAt(T+60000, Config{})
	a.Apply(evs)
	b := mkAt(T+60000, Config{})
	for _, e := range evs {
		ap(b, e)
	}
	eq(t, res(a, "A", "B", "C"), "A:null B:A C:B")
	eq(t, res(b, "A", "B", "C"), res(a, "A", "B", "C"))
	ap(a, mm("Z", "omp", T+9e6, "Zm"))
	eq(t, res(a, "A", "B", "C"), "A:null B:A C:B")
}

func TestR22_03StartCwdTieBreak(t *testing.T) {
	T := 1_700_000_000_000.0
	base := []E{mm("P", "claude", T-5000, "Pm", cwd("/w")), spw("P", "claude", T, "h", "omp"), mm("D", "omp", T+3000, "Dm", cwd("/w"))}
	c1 := mm("C", "omp", T+1000, "C1", cwd("/w"))
	c2 := mm("C", "omp", T+50000, "C2", cwd("/elsewhere"))
	for _, ord := range [][]E{{c1, c2}, {c2, c1}} {
		st := mkAt(T+600000, Config{})
		st.Apply(base)
		for _, e := range ord {
			ap(st, e)
		}
		eq(t, st.Get("C").Cwd, "/elsewhere")
		eq(t, st.Get("C").ParentID, "P")
		eq(t, st.Get("D").ParentID, "")
	}
}

func TestR23_01PlanAppliedAsWhole(t *testing.T) {
	T := 1_700_000_000_000.0
	pre := []E{mm("D", "claude", T, "Dm", cwd("/w")), mm("A", "omp", T+1000, "Am", cwd("/w")), mm("C", "omp", T+1150, "Cm", cwd("/w")), spw("C", "omp", T+1200, "k2", "omp")}
	late := []E{spw("A", "omp", T+1000, "k1", "omp"), spw("D", "claude", T+1100, "k3", "omp")}
	a := mkAt(T+60000, Config{})
	a.Apply(append(append([]E{}, pre...), late...))
	b := mkAt(T+60000, Config{})
	b.Apply(pre)
	b.Apply(late)
	eq(t, res(b, "A", "C", "D"), res(a, "A", "C", "D"))
}

func TestR23_02FreedHint(t *testing.T) {
	T := 1_700_000_000_000.0
	st := mkAt(T+600000, Config{})
	st.Apply([]E{mm("P1", "claude", T-5000, "P1m", cwd("/w")), mm("P2", "claude", T-5000, "P2m", cwd("/w")), spw("P1", "claude", T, "h", "omp"),
		mm("C", "omp", T+1000, "Cm", cwd("/w")), mm("D", "omp", T+3000, "Dm", cwd("/w"))})
	eq(t, st.Get("C").ParentID, "P1")
	ap(st, mm("C", "omp", T+2000, "Cdef", parent("P2", false)))
	eq(t, st.Get("C").ParentID, "P2")
	eq(t, st.Get("D").ParentID, "P1")
}

func TestR24_01CrossHarness(t *testing.T) {
	T := 1_700_000_000_000.0
	A := []E{mm("A", "claude", T+1200, "a0", cwd("/p")), spw("A", "claude", T+1500, "ah", "omp", cwd("/p"))}
	B := []E{mm("B", "omp", T+1300, "b0", cwd("/p")), spw("B", "omp", T+1600, "bh", "claude", cwd("/p"))}
	out := map[string]bool{}
	for _, evs := range [][]E{append(append([]E{}, A...), B...), append(append([]E{}, B...), A...)} {
		st := mkAt(T+600000, Config{})
		st.Apply(evs)
		out[res(st, "A", "B")] = true
		one := mkAt(T+600000, Config{})
		for _, e := range evs {
			ap(one, e)
		}
		out[res(one, "A", "B")] = true
	}
	eq(t, len(out), 1, out)
}

func TestR25_06ManySpawns(t *testing.T) {
	T := 1_700_000_000_000.0
	N := 310
	var evs []E
	for i := 0; i < N; i++ {
		tt := T + float64(i)*600_000
		evs = append(evs, mm(fmt.Sprintf("C%d", i), "claude", tt, fmt.Sprintf("c%d", i), cwd("/p")),
			spw(fmt.Sprintf("C%d", i), "claude", tt+1000, fmt.Sprintf("h%d", i), "omp", cwd("/p")),
			mm(fmt.Sprintf("O%d", i), "omp", tt+3000, fmt.Sprintf("o%d", i), cwd("/p")))
	}
	rev := make([]E, len(evs))
	for i := range evs {
		rev[len(evs)-1-i] = evs[i]
	}
	for _, order := range [][]E{evs, rev} {
		st := mkAt(T+float64(N)*600_000, Config{})
		st.Apply(order)
		for i := 0; i < N; i++ {
			eq(t, st.Get(fmt.Sprintf("O%d", i)).ParentID, fmt.Sprintf("C%d", i))
		}
	}
}

func TestR25_07CwdWithoutTs(t *testing.T) {
	T := 1_700_000_000_000.0
	st := mkAt(T+600_000, Config{})
	st.Apply([]E{mm("P", "claude", T, "p", cwd("/a")), spw("P", "claude", T+1000, "h", "omp"), mm("O1", "omp", T+2000, "o1", cwd("/b")), mm("O2", "omp", T+3000, "o2")})
	ap(st, mm("O2", "omp", math.NaN(), "o2b", cwd("/a")))
	before := res(st, "O1", "O2")
	ch := ap(st, mm("X", "codex", T+9e6, "x"))
	eq(t, res(st, "O1", "O2"), before)
	eq(t, fmt.Sprint(ids(ch)), "[X]")
}

func TestR27_04ForkCopiesOwnedByParent(t *testing.T) {
	iso := func(s string) float64 { tm, _ := time.Parse(time.RFC3339, s); return float64(tm.UnixMilli()) }
	k := func(id, s string) string { return "pi:msg:" + id + "@" + jsx.NumString(iso(s)) }
	u := func(sid, id, ts string, o ...opt) E {
		return ev(sid, iso(ts), "usage", append([]opt{h("pi"), key(k(id, ts)), model("m"), provider("p"), toks(100, 10, 0, 0), cost(0.01)}, o...)...)
	}
	orig := []E{ev("ORIG", iso("2026-01-01T00:00:00Z"), "session", h("pi"), cwd("/p")), u("ORIG", "a1", "2026-01-01T00:01:00Z"), u("ORIG", "a2", "2026-01-01T00:02:00Z")}
	fork := []E{ev("FORK", iso("2026-01-01T05:00:00Z"), "session", h("pi"), cwd("/p"), parent("ORIG", false)),
		u("FORK", "a1", "2026-01-01T00:01:00Z", copied("ORIG")), u("FORK", "a2", "2026-01-01T00:02:00Z", copied("ORIG")), u("FORK", "b1", "2026-01-01T05:01:00Z")}
	for _, order := range [][]E{append(append([]E{}, orig...), fork...), append(append([]E{}, fork...), orig...)} {
		st := mkAt(iso("2026-01-02T00:00:00Z"), Config{})
		st.Apply(order)
		eq(t, st.UsageOwner(k("a1", "2026-01-01T00:01:00Z")), "ORIG")
		eq(t, st.UsageOwner(k("b1", "2026-01-01T05:01:00Z")), "FORK")
		eq(t, st.Snapshot().Totals.Tokens.In, int64(300))
		eq(t, st.Get("ORIG").ReportedCost, 0.02)
	}
}

// review-fixes

func TestGlobalUsageKeyCountedOnce(t *testing.T) {
	st := mkAt(T0, Config{})
	ap(st, ev("sess-A", T0, "usage", key("claude:msg_1"), toks(100, 5, 0, 0)))
	ap(st, ev("sess-B", T0, "usage", key("claude:msg_1"), toks(100, 5, 0, 0)))
	eq(t, st.Snapshot().Totals.Tokens.In, int64(100))
}

func TestLivePidFinishOnce(t *testing.T) {
	for _, reg := range []string{"idle", "waiting"} {
		st := mkAt(T0, Config{IdleMs: 90_000, FinishMs: 300_000, GraceMs: 20_000})
		ap(st, ev("a", T0, "session", key("s")), ev("a", T0, "message", key("m"), text("hi")))
		hints := hintMap("a", bp(true), reg)
		st.Tick(T0+10_000, hints)
		tr := append(st.Tick(T0+310_000, hints), st.Tick(T0+335_000, hints)...)
		fin := finished(tr)
		eq(t, len(fin), 1)
		eq(t, fin[0].IsRoot, true)
		eq(t, len(st.Tick(T0+400_000, hints)), 0)
		eq(t, len(st.Tick(T0+500_000, hints)), 0)
	}
}

// review-round2

func TestSpawnCwdTieBreak(t *testing.T) {
	s := mkA()
	ap(s, sess("P", T0, cwd("/fake/p")), spawnEv("P", T0+5*S, "omp"))
	ap(s, sess("C", T0+8*S, h("omp"), cwd("/elsewhere")))
	eq(t, s.Get("C").ParentID, "P")
	u := mkA()
	ap(u, sess("P", T0, cwd("/fake/p")), sess("X", T0+6*S, h("omp"), cwd("/other")), sess("Y", T0+8*S, h("omp"), cwd("/fake/p")))
	ap(u, spawnEv("P", T0+5*S, "omp"))
	eq(t, u.Get("Y").ParentID, "P")
	eq(t, u.Get("X").ParentID, "")
}

func TestPendingParallel(t *testing.T) {
	s := mkA()
	o := h("omp")
	ap(s, sess("P", T0, o), toolEv("P", T0+S, "read", o, call("a")), toolEv("P", T0+S, "bash", o, call("b")))
	ap(s, prog("P", T0+2*S, o, started(), call("a")))
	eq(t, *s.Detail("P").PendingTool, PendingTool{Name: "bash", Since: T0 + S})
	s.Tick(T0+3*S, alive("P"))
	s.Tick(T0+S+cfgA.PermissionMs+S, alive("P"))
	eq(t, *s.Get("P").Attention, Attention{Kind: "permission", Since: T0 + S, Tool: "bash"})
	ap(s, prog("P", T0+50*S, o, call("a")))
	eq(t, s.Detail("P").PendingTool.Name, "bash")
	s.Tick(T0+51*S, alive("P"))
	s.Tick(T0+50*S+cfgA.PermissionMs+S, alive("P"))
	eq(t, s.Get("P").Attention.Kind, "permission")
	ap(s, prog("P", T0+52*S, o, call("b")))
	ap(s, toolEv("P", T0+S, "bash", o, call("b")))
	ok(t, s.Detail("P").PendingTool == nil)
}

func TestPendingAnonSlot(t *testing.T) {
	s := mkA()
	ap(s, sess("A", T0), toolEv("A", T0+S, "Bash"))
	ap(s, prog("A", T0+2*S))
	ok(t, s.Detail("A").PendingTool == nil)
	ap(s, toolEv("A", T0+3*S, "x", call("1")), toolEv("A", T0+3*S, "y", call("2")))
	ap(s, usage("A", T0+4*S))
	eq(t, s.Detail("A").PendingTool.Name, "x")
	ap(s, msgEv("A", T0+5*S, role("assistant")))
	ok(t, s.Detail("A").PendingTool == nil)
	// heartbeats prove life only
	ap(s, toolEv("A", T0+6*S, "z"), prog("A", T0+7*S, heartbeat()))
	eq(t, s.Detail("A").PendingTool.Name, "z")
}

func TestClaudeNeverPermission(t *testing.T) {
	s := mkA()
	ap(s, sess("C", T0), toolEv("C", T0+S, "Bash", call("b1")), prog("C", T0+2*S, started(), call("b1")), prog("C", T0+3*S, call("b1")))
	ap(s, toolEv("C", T0+4*S, "mcp__x__search", call("m1")))
	s.Tick(T0+5*S, alive("C"))
	s.Tick(T0+4*S+cfgA.PermissionMs+S, alive("C"))
	eq(t, s.Get("C").Attention.Kind, "tool-quiet")
	o := h("omp")
	ap(s, sess("O", T0, o), toolEv("O", T0+S, "bash", o, call("a")), prog("O", T0+2*S, o, started(), call("a")), prog("O", T0+3*S, o, call("a")))
	ap(s, toolEv("O", T0+4*S, "Task", o, call("t")))
	s.Tick(T0+5*S, alive("O"))
	s.Tick(T0+4*S+cfgA.PermissionMs+S, alive("O"))
	ok(t, s.Get("O").Attention == nil)
}

func TestLongSilentToolNotFinished(t *testing.T) {
	mkX := func() *Store {
		s := mkA()
		ap(s, sess("X", T0, h("codex")), usage("X", T0+S, h("codex"), stop("tool_use")), toolEv("X", T0+2*S, "shell", h("codex"), call("c")))
		return s
	}
	s := mkX()
	type at struct {
		tr Transition
		at float64
	}
	var out []at
	for x := 3.0; x <= 50*60; x += 30 {
		for _, tr := range finished(s.Tick(T0+x*S, nil)) {
			out = append(out, at{tr, x})
		}
	}
	for _, x := range out {
		ok(t, x.at*S >= 30*MIN, "held until pendingHoldMs")
		ok(t, !x.tr.MidTurn)
	}
	dead := mkX()
	dh := hintMap("X", bp(false), "")
	tr := append(append(dead.Tick(T0+10*MIN, dh), dead.Tick(T0+11*MIN, dh)...), dead.Tick(T0+12*MIN, dh)...)
	fin := finished(tr)
	ok(t, len(fin) > 0 && fin[0].MidTurn)
}

func TestTimelineDropAndFloor(t *testing.T) {
	s := mkAt(T0+31*3_600_000, cfgA)
	batch := []E{sess("OLD", T0), msgEv("OLD", T0+S), msgEv("OLD", T0+2*S, role("user"))}
	s.Apply(batch)
	eq(t, len(s.Detail("OLD").Timeline), 2)
	ap(s, sess("LIVE", T0+30*3_600_000), msgEv("LIVE", T0+30*3_600_000+S))
	s.Tick(T0+30*3_600_000+2*S, alive("LIVE"))
	eq(t, len(s.Detail("OLD").Timeline), 0)
	eq(t, len(s.Detail("LIVE").Timeline), 1)
	s.Apply(batch)
	eq(t, len(s.Detail("OLD").Timeline), 0)
	ap(s, msgEv("OLD", T0+30*3_600_000+5*S))
	eq(t, len(s.Detail("OLD").Timeline), 1)
}

func TestTimelineTotalCap(t *testing.T) {
	s := mkA()
	for i := 0; i < 160; i++ {
		id := fmt.Sprintf("S%d", i)
		evs := []E{sess(id, T0+float64(i))}
		for k := 0; k < 600; k++ {
			evs = append(evs, msgEv(id, T0+float64(i)*1000+float64(k), text(fmt.Sprintf("m%d", k))))
		}
		s.Apply(evs)
	}
	total := 0
	for i := 0; i < 160; i++ {
		total += len(s.Detail(fmt.Sprintf("S%d", i)).Timeline)
	}
	ok(t, total <= 60_000, total)
	eq(t, total, s.tlTotal)
	eq(t, len(s.Detail("S0").Timeline), 0)
	eq(t, len(s.Detail("S159").Timeline), 600)
}

// open-findings

func TestF1SanitiseTokens(t *testing.T) {
	st := mkAt(1000, Config{})
	ap(st, ev("s", 1, "usage", key("a"), h("x"), toks(1<<62, -4, 2, 0), cost(math.Inf(1))),
		ev("s", 2, "usage", key("b"), h("x"), toks(5, 5, 0, 0), cost(-3)))
	s := st.Get("s")
	eq(t, s.Tokens, Tokens{1e12 + 5, 5, 2, 0})
	eq(t, s.ReportedCost, 0.0)
	snap := st.Snapshot()
	ok(t, !math.IsInf(snap.Totals.ReportedCost, 0) && !math.IsNaN(snap.Totals.ReportedCost))
}

func TestF5CostExact(t *testing.T) {
	costs := []float64{0.1, 0.2, 0.3, 0.7, 0.000001, 1.1, 2.3}
	mkU := func(i int, c float64) E {
		return ev("s", float64(i+1), "usage", key(fmt.Sprintf("k%d", i)), h("x"), toks(1, 0, 0, 0), cost(c))
	}
	clean := mkAt(0, Config{})
	var evs []E
	for i, c := range costs {
		evs = append(evs, mkU(i, c))
	}
	clean.Apply(evs)
	churn := mkAt(0, Config{})
	for round := 0; round < 20; round++ {
		var b []E
		add := 0.11
		if round%2 == 1 {
			add = 0.37
		}
		for i, c := range costs {
			b = append(b, mkU(i, c+add))
		}
		churn.Apply(b)
	}
	churn.Apply(evs)
	eq(t, churn.Get("s").ReportedCost, clean.Get("s").ReportedCost)
	eq(t, churn.Snapshot().Totals.ReportedCost, clean.Snapshot().Totals.ReportedCost)
}
