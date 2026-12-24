package workflowruns

import (
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"

	"kulis/internal/event"
	"kulis/internal/sessusage"
)

var T0 = float64(time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC).UnixMilli())

func wf(sid string, ts float64, p *event.Plan) *event.Event {
	return &event.Event{SessionID: sid, Harness: "claude", Ts: ts, Plan: p}
}

func phase(runID string) *event.Plan {
	return &event.Plan{Source: "workflow", Op: "phase", RunID: runID}
}

func jr(runID, typ, ph, agentID, label string) *event.Plan {
	return &event.Plan{Source: "workflow", Op: "phase", RunID: runID, Journal: &event.Journal{Type: typ, Phase: ph, AgentID: agentID, Label: label}}
}

func withPhases(runID string, phases ...string) *event.Plan {
	return &event.Plan{Source: "workflow", Op: "phase", RunID: runID, Phases: phases, HasPhases: true}
}

func finish(runID string) *event.Plan {
	return &event.Plan{Source: "workflow", Op: "finish", RunID: runID}
}

func f(v float64) *float64 { return &v }
func s(v string) *string   { return &v }

// norm round-trips v through JSON so maps and structs compare by shape.
func norm(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func eqJSON(t *testing.T, got, want any, msg string) {
	t.Helper()
	g, w := norm(t, got), norm(t, want)
	if !reflect.DeepEqual(g, w) {
		gb, _ := json.Marshal(g)
		wb, _ := json.Marshal(w)
		t.Fatalf("%s:\n got  %s\n want %s", msg, gb, wb)
	}
}

func TestPhasesCleanedDedupedCapped(t *testing.T) {
	wr := New(Options{})
	phases := []string{"  alpha  ", "beta", "alpha", "", "   ", strings.Repeat("p", 200)}
	for i := 0; i < 60; i++ {
		phases = append(phases, "phase-"+string(rune('a'+i%26))+string(rune('0'+i/26)))
	}
	p := withPhases("r1", phases...)
	p.CallID = "call-1"
	wr.Observe(wf("s1", T0, p))
	run := wr.List()[0]
	if run.RunID != "r1" || run.SessionID != "s1" || run.Harness != "claude" || *run.CallID != "call-1" {
		t.Fatalf("ids: %+v", run)
	}
	if len(run.Phases) != 50 {
		t.Fatalf("phases %d", len(run.Phases))
	}
	eqJSON(t, run.Phases[:3], []string{"alpha", "beta", strings.Repeat("p", 120)}, "first phases")
	if run.Done || run.Current != nil || run.StartedAt != T0 || run.LastTs != T0 || len(run.Agents) != 0 {
		t.Fatalf("state: %+v", run)
	}
}

func TestJournalLaunchedStartedResult(t *testing.T) {
	wr := New(Options{})
	wr.Observe(wf("s1", T0, withPhases("r1", "a", "b", "c")))
	wr.Observe(wf("s1", T0+10, jr("r1", "launched", "a", "", "L1")))
	wr.Observe(wf("s1", T0+5, jr("r1", "started", "a", "ag0", "")))
	wr.Observe(wf("s1", T0+20, jr("r1", "started", "b", "ag1", "L1")))
	wr.Observe(wf("s1", T0+30, jr("r1", "started", "b", "", "L2")))
	wr.Observe(wf("s1", T0+40, jr("r1", "result", "b", "ag1", "")))
	wr.Observe(wf("s1", T0+50, jr("r1", "result", "", "", "L3")))
	run := wr.List()[0]
	if *run.Current != "b" || run.StartedAt != T0 || run.LastTs != T0+50 {
		t.Fatalf("run %+v", run)
	}
	eqJSON(t, run.PhaseTimes, map[string]float64{"a": T0 + 5, "b": T0 + 20}, "phaseTimes")
	by := map[string]Agent{}
	for _, a := range run.Agents {
		k := a.Label
		if a.ID != nil {
			k = *a.ID
		}
		by[k] = a
	}
	if !by["L1"].Active || by["L1"].StartedAt != T0+10 || *by["L1"].Phase != "a" {
		t.Fatalf("L1 %+v", by["L1"])
	}
	eqJSON(t, by["ag1"], map[string]any{"id": "ag1", "label": "L1", "phase": "b", "startedAt": T0 + 20, "resultAt": T0 + 40, "active": false}, "ag1")
	if by["L2"].StartedAt != T0+30 || !by["L2"].Active {
		t.Fatal("L2")
	}
	eqJSON(t, by["L3"], map[string]any{"id": nil, "label": "L3", "phase": nil, "startedAt": T0 + 50, "resultAt": T0 + 50, "active": false}, "L3")
	if !by["ag0"].Active || by["ag0"].StartedAt != T0+5 {
		t.Fatal("ag0")
	}
	var starts []float64
	for _, a := range run.Agents {
		starts = append(starts, a.StartedAt)
	}
	eqJSON(t, starts, []float64{T0 + 5, T0 + 10, T0 + 20, T0 + 30, T0 + 50}, "agent order")
}

func TestFinishKeepsCurrent(t *testing.T) {
	wr := New(Options{})
	wr.Observe(wf("s1", T0, withPhases("r1", "a", "b")))
	wr.Observe(wf("s1", T0+10, jr("r1", "started", "a", "ag1", "")))
	wr.Observe(wf("s1", T0+20, finish("r1")))
	run := wr.List()[0]
	if !run.Done || *run.EndedAt != T0+20 || *run.Current != "a" || run.LastTs != T0+20 || run.Agents[0].Active {
		t.Fatalf("run %+v", run)
	}
}

func TestAgentsFinishMatchesCallID(t *testing.T) {
	wr := New(Options{})
	p := phase("r1")
	p.CallID = "c1"
	wr.Observe(wf("s1", T0, p))
	wr.Observe(wf("s1", T0+1, jr("r1", "started", "a", "ag1", "")))
	p2 := phase("r2")
	p2.CallID = "c2"
	wr.Observe(wf("s1", T0+2, p2))
	p3 := phase("r1")
	p3.CallID = "c1"
	wr.Observe(wf("s2", T0+3, p3))
	wr.Observe(wf("s1", T0+10, &event.Plan{Source: "agents", Op: "finish", CallID: "c1"}))
	by := map[string]Run{}
	for _, r := range wr.List() {
		by[r.SessionID+":"+r.RunID] = r
	}
	if !by["s1:r1"].Done || *by["s1:r1"].EndedAt != T0+10 || by["s1:r1"].Agents[0].Active {
		t.Fatal("s1:r1")
	}
	if by["s1:r2"].Done || by["s2:r1"].Done {
		t.Fatal("others closed")
	}
	wr.Observe(wf("s1", T0+20, &event.Plan{Source: "agents", Op: "finish", CallID: "nope"}))
	wr.Observe(wf("s1", T0+21, &event.Plan{Source: "agents", Op: "finish"}))
	for _, r := range wr.List() {
		if r.Key == "s1\x00r2" && r.Done {
			t.Fatal("r2 closed")
		}
	}
}

func ids(rs []Run) []string {
	out := []string{}
	for _, r := range rs {
		out = append(out, r.RunID)
	}
	return out
}

func TestPrune(t *testing.T) {
	wr := New(Options{})
	wr.capRuns = 3
	wr.Observe(wf("s1", T0+300, phase("new")))
	wr.Observe(wf("s1", T0+100, phase("old")))
	wr.Observe(wf("s1", T0+200, phase("mid")))
	wr.Observe(wf("s1", T0+50, phase("oldest")))
	eqJSON(t, ids(wr.List()), []string{"new", "mid", "old"}, "prune")
	wr.Observe(wf("s1", T0+400, phase("old")))
	wr.Observe(wf("s1", T0+500, phase("fresh")))
	eqJSON(t, ids(wr.List()), []string{"fresh", "old", "new"}, "prune 2")
}

func TestListCopies(t *testing.T) {
	wr := New(Options{})
	wr.Observe(wf("s1", T0, withPhases("r1", "a")))
	wr.Observe(wf("s1", T0+5, jr("r1", "started", "a", "ag1", "")))
	wr.Observe(wf("s2", T0+1, withPhases("r2", "x")))
	listed := wr.List()
	eqJSON(t, ids(listed), []string{"r1", "r2"}, "order")
	listed[0].Phases = append(listed[0].Phases, "mutated")
	listed[0].Phases[0] = "zz"
	listed[0].Agents[0].Active = false
	listed[0].PhaseTimes["a"] = 999
	listed[0].PhaseTimeline[0].Title = "mutated"
	again := wr.List()
	eqJSON(t, again[0].Phases, []string{"a"}, "phases")
	if !again[0].Agents[0].Active || again[0].PhaseTimes["a"] != T0+5 || *again[0].Current != "a" || again[0].PhaseTimeline[0].Title != "a" {
		t.Fatal("not detached")
	}
}

func TestMalformedAndNowFallback(t *testing.T) {
	clock := T0 + 77
	wr := New(Options{Now: func() float64 { return clock }})
	wr.Observe(nil)
	wr.Observe(&event.Event{})
	wr.Observe(wf("", T0, phase("r1")))
	wr.Observe(wf("s1", T0, phase("")))
	wr.Observe(&event.Event{SessionID: "s1", Ts: T0})
	wr.Observe(wf("s1", T0, jr("r1", "started", "", "", "")))
	wr.Observe(wf("s1", math.NaN(), phase("r1")))
	l := wr.List()
	if len(l) != 1 || l[0].LastTs != clock || l[0].StartedAt != T0 || len(l[0].Agents) != 0 {
		t.Fatalf("%+v", l)
	}
	// A panicking clock falls back to 0.
	wp := New(Options{Now: func() float64 { panic("boom") }})
	wp.Observe(wf("s1", math.NaN(), phase("r1")))
	if wp.List()[0].LastTs != 0 {
		t.Fatal("panic clock")
	}
}

func TestRunIDClipped(t *testing.T) {
	wr := New(Options{})
	long := strings.Repeat("r", 100)
	wr.Observe(wf("s1", T0, phase(long)))
	wr.Observe(wf("s1", T0+15, jr(long, "result", "", "", "")))
	run := wr.List()[0]
	if len(run.RunID) != 80 || run.LastTs != T0+15 || len(run.Agents) != 0 {
		t.Fatalf("%+v", run)
	}
}

func TestDerivePhases(t *testing.T) {
	base := &Run{Phases: []string{"a", "b", "c"}, Current: s("b"), PhaseTimes: map[string]float64{"a": 10, "b": 20}}
	eqJSON(t, DerivePhases(base), []any{
		map[string]any{"title": "a", "status": "completed", "startedAt": 10},
		map[string]any{"title": "b", "status": "in_progress", "startedAt": 20},
		map[string]any{"title": "c", "status": "pending", "startedAt": nil},
	}, "base")
	eqJSON(t, DerivePhases(&Run{Phases: []string{"a", "b"}, Done: true, PhaseTimes: map[string]float64{"a": 5}}), []any{
		map[string]any{"title": "a", "status": "completed", "startedAt": 5},
		map[string]any{"title": "b", "status": "completed", "startedAt": nil},
	}, "done")
	pend := []any{
		map[string]any{"title": "a", "status": "pending", "startedAt": nil},
		map[string]any{"title": "b", "status": "pending", "startedAt": nil},
	}
	eqJSON(t, DerivePhases(&Run{Phases: []string{"a", "b"}}), pend, "no current")
	eqJSON(t, DerivePhases(&Run{Phases: []string{"a", "b"}, Current: s("zzz")}), pend, "unknown current")
	eqJSON(t, DerivePhases(&Run{Phases: []string{}, Done: true}), []any{}, "empty")
	eqJSON(t, DerivePhases(nil), []any{}, "nil")
	wr := New(Options{})
	wr.Observe(wf("s1", T0, withPhases("r1", "x", "y")))
	wr.Observe(wf("s1", T0+1, jr("r1", "started", "y", "", "")))
	l := wr.List()
	eqJSON(t, DerivePhases(&l[0]), []any{
		map[string]any{"title": "x", "status": "completed", "startedAt": nil},
		map[string]any{"title": "y", "status": "in_progress", "startedAt": T0 + 1},
	}, "listed")
}

// ---- phase timeline / economics ----

func TestPhaseTimeline(t *testing.T) {
	wr := New(Options{})
	wr.Observe(wf("s1", T0, withPhases("r1", "a", "b", "c")))
	wr.Observe(wf("s1", T0+100, jr("r1", "started", "a", "a1", "")))
	wr.Observe(wf("s1", T0+200, jr("r1", "result", "a", "a1", "")))
	wr.Observe(wf("s1", T0+250, jr("r1", "started", "b", "b1", "")))
	wr.Observe(wf("s1", T0+300, jr("r1", "result", "b", "b1", "")))
	wr.Observe(wf("s1", T0+400, jr("r1", "started", "b", "b2", "")))
	wr.Observe(wf("s1", T0+550, jr("r1", "result", "b", "b2", "")))
	wr.Observe(wf("s1", T0+600, jr("r1", "started", "a", "a2", "")))
	wr.Observe(wf("s1", T0+750, jr("r1", "result", "a", "a2", "")))
	wr.Observe(wf("s1", T0+1000, finish("r1")))
	run := wr.List()[0]
	tl := run.PhaseTimeline
	type row struct {
		Title         string   `json:"title"`
		Status        string   `json:"status"`
		StartedAt     *float64 `json:"startedAt"`
		EndedAt       *float64 `json:"endedAt"`
		DurationMs    *float64 `json:"durationMs"`
		PreviousPhase *string  `json:"previousPhase"`
	}
	var got []row
	for _, p := range tl {
		got = append(got, row{p.Title, p.Status, p.StartedAt, p.EndedAt, p.DurationMs, p.PreviousPhase})
	}
	eqJSON(t, got, []row{
		{"a", "completed", f(T0 + 100), f(T0 + 250), f(150), nil},
		{"b", "completed", f(T0 + 250), f(T0 + 600), f(350), s("a")},
		{"a", "completed", f(T0 + 600), f(T0 + 1000), f(400), s("b")},
		{"c", "pending", nil, nil, nil, s("a")},
	}, "timeline")
	if !tl[2].Rework || tl[0].Rework || run.ReworkCount != 1 {
		t.Fatal("rework")
	}
	if b, _ := json.Marshal(tl[0]); strings.Contains(string(b), "rework") {
		t.Fatal("rework key present on non-rework row")
	}
	want := [][2]float64{{1, 100}, {2, 200}, {1, 150}, {0, 0}}
	for i, w := range want {
		if float64(tl[i].AgentCount) != w[0] || tl[i].AgentMs != w[1] {
			t.Fatalf("row %d agents %d/%v", i, tl[i].AgentCount, tl[i].AgentMs)
		}
	}
	eqJSON(t, run.PhaseTimes, map[string]float64{"a": T0 + 100, "b": T0 + 250}, "phaseTimes")
}

func TestActiveRunRetries(t *testing.T) {
	wr := New(Options{})
	wr.Observe(wf("s1", T0, withPhases("r1", "a", "b")))
	wr.Observe(wf("s1", T0+10, jr("r1", "started", "a", "x", "")))
	wr.Observe(wf("s1", T0+20, jr("r1", "result", "a", "x", "")))
	wr.Observe(wf("s1", T0+30, jr("r1", "started", "a", "x", "")))
	wr.Observe(wf("s1", T0+40, jr("r1", "result", "a", "x", "")))
	run := wr.List()[0]
	if run.Done || run.Retries != 1 || run.ReworkCount != 0 {
		t.Fatalf("%+v", run)
	}
	first := run.PhaseTimeline[0]
	if first.Status != "in_progress" || first.EndedAt != nil || *first.DurationMs != 30 || first.AgentMs != 10 {
		t.Fatalf("first %+v", first)
	}
	if run.PhaseTimeline[1].Status != "pending" {
		t.Fatal("pending")
	}
	wr.Observe(wf("s1", T0+100, finish("r1")))
	run = wr.List()[0]
	p := run.PhaseTimeline[0]
	if p.Status != "completed" || *p.EndedAt != T0+100 || *p.DurationMs != 90 {
		t.Fatalf("finished %+v", p)
	}
}

func urow(ts float64, api, billed *float64, basis string, tk sessusage.Tokens) sessusage.Row {
	return sessusage.Row{Ts: ts, ApiEquivalentUsd: api, BilledUsd: billed, Basis: s(basis), Tokens: tk}
}

func ph(m map[string]any, i int) map[string]any { return m["phases"].([]any)[i].(map[string]any) }

func TestPhaseEconomicsAllocation(t *testing.T) {
	wr := New(Options{})
	wr.Observe(wf("s1", T0, withPhases("r1", "Plan", "Build", "Verify")))
	wr.Observe(wf("s1", T0+100, jr("r1", "started", "Plan", "a1", "")))
	wr.Observe(wf("s1", T0+450, jr("r1", "result", "Plan", "a1", "")))
	wr.Observe(wf("s1", T0+500, jr("r1", "started", "Build", "b1", "")))
	wr.Observe(wf("s1", T0+650, jr("r1", "result", "Build", "b1", "")))
	wr.Observe(wf("s1", T0+700, jr("r1", "started", "Verify", "v1", "")))
	wr.Observe(wf("s1", T0+900, finish("r1")))
	run := wr.List()[0]
	tk := func(in, out, cr, cw float64) sessusage.Tokens {
		return sessusage.Tokens{In: in, Out: out, CacheRead: cr, CacheWrite: cw}
	}
	usage := []sessusage.Row{
		urow(T0-50, f(9), f(9), "billed", tk(1, 0, 0, 0)),
		urow(T0+50, f(8), f(8), "billed", tk(1, 0, 0, 0)),
		urow(T0+100, f(0.5), nil, "notional", tk(100, 50, 10, 5)),
		urow(T0+499, nil, nil, "unpriced", tk(10, 5, 0, 0)),
		urow(T0+500, f(1.25), f(1.0), "billed", tk(200, 0, 0, 0)),
		urow(T0+650, f(0.25), nil, "notional", tk(1000, 0, 0, 0)),
		urow(T0+700, nil, nil, "unpriced", tk(7, 0, 0, 0)),
		urow(T0+900, nil, nil, "unpriced", tk(3, 0, 0, 0)),
		urow(T0+901, f(99), f(99), "billed", tk(999, 0, 0, 0)),
	}
	before, _ := json.Marshal([]any{run, usage})
	out := PhaseEconomics(&run, usage)
	after, _ := json.Marshal([]any{run, usage})
	if string(before) != string(after) {
		t.Fatal("inputs mutated")
	}
	if out["totalDurationMs"].(float64) != 800 || len(out["phases"].([]any)) != 3 {
		t.Fatalf("%v", out)
	}
	eqJSON(t, ph(out, 0), map[string]any{"title": "Plan", "startedAt": T0 + 100, "endedAt": T0 + 500, "durationMs": 400,
		"apiEquivalentUsd": 0.5, "billedUsd": nil, "calls": 2, "tokensTotal": 180, "pricedCalls": 1, "unpricedCalls": 1, "agents": 1}, "plan")
	eqJSON(t, ph(out, 1), map[string]any{"title": "Build", "startedAt": T0 + 500, "endedAt": T0 + 700, "durationMs": 200,
		"apiEquivalentUsd": 1.5, "billedUsd": 1, "calls": 2, "tokensTotal": 1200, "pricedCalls": 2, "unpricedCalls": 0, "agents": 1}, "build")
	eqJSON(t, ph(out, 2), map[string]any{"title": "Verify", "startedAt": T0 + 700, "endedAt": T0 + 900, "durationMs": 200,
		"apiEquivalentUsd": nil, "billedUsd": nil, "calls": 2, "tokensTotal": 10, "pricedCalls": 0, "unpricedCalls": 2, "agents": 1}, "verify")
}

func TestPhaseEconomicsLiveAndMalformed(t *testing.T) {
	wr := New(Options{})
	wr.Observe(wf("s1", T0, withPhases("r1", "Only")))
	wr.Observe(wf("s1", T0+100, jr("r1", "started", "Only", "", "")))
	live := wr.List()[0]
	out := PhaseEconomics(&live, []sessusage.Row{urow(T0+500, f(2), nil, "notional", sessusage.Tokens{In: 5})})
	p := ph(out, 0)
	if p["endedAt"] != nil || p["calls"].(int) != 1 || p["apiEquivalentUsd"].(float64) != 2 {
		t.Fatalf("%v", p)
	}
	empty := map[string]any{"phases": []any{}, "totalDurationMs": 0}
	eqJSON(t, PhaseEconomics(&Run{Phases: []string{"a"}, StartedAt: T0}, []sessusage.Row{{Ts: T0 + 5, ApiEquivalentUsd: f(1)}}), empty, "no starts")
	eqJSON(t, PhaseEconomics(nil, nil), empty, "nil")
	eqJSON(t, PhaseEconomics(&Run{}, nil), empty, "zero run")
	e := ph(PhaseEconomics(&live, nil), 0)
	if e["calls"].(int) != 0 || e["apiEquivalentUsd"] != nil || e["billedUsd"] != nil || e["tokensTotal"].(float64) != 0 {
		t.Fatalf("%v", e)
	}
	mal := PhaseEconomics(&live, []sessusage.Row{
		{Ts: math.NaN()},
		{Ts: T0 + 200, Tokens: sessusage.Tokens{In: -5, Out: math.Inf(1), CacheRead: 3}, ApiEquivalentUsd: f(-1), BilledUsd: f(-2), Basis: s("billed")},
		{Ts: T0 + 220, Tokens: sessusage.Tokens{In: 1e300, Out: 1e300}, ApiEquivalentUsd: f(1e300), BilledUsd: f(1e300), Basis: s("notional")},
	})
	if _, err := json.Marshal(mal); err != nil {
		t.Fatal("non-finite in output", err)
	}
	for _, k := range []string{"startedAt", "durationMs", "tokensTotal"} {
		if v := ph(mal, 0)[k].(float64); math.IsNaN(v) || math.IsInf(v, 0) {
			t.Fatal(k)
		}
	}
	// A hostile agent list never panics.
	PhaseEconomics(&Run{PhaseTimeline: []TimelineRow{{Title: "x", StartedAt: f(5)}}, Agents: []Agent{{StartedAt: math.NaN()}}}, nil)
}

func TestPhaseEconomicsOfTimeline(t *testing.T) {
	agents := []Agent{{Label: "x", Phase: s("Plan"), StartedAt: T0 + 100, ResultAt: f(T0 + 200)}}
	api := &Run{
		StartedAt: T0, LastTs: T0 + 900, EndedAt: f(T0 + 900), Done: true, Agents: agents,
		PhaseTimeline: assembleTimeline([]phaseStart{{"Plan", T0 + 100, 0}, {"Build", T0 + 500, 1}}, []string{"Plan", "Build", "Later"},
			true, T0+900, T0+900, agents),
	}
	out := PhaseEconomics(api, []sessusage.Row{
		urow(T0+200, f(0.25), nil, "notional", sessusage.Tokens{In: 10, Out: 5}),
		urow(T0+600, nil, nil, "unpriced", sessusage.Tokens{In: 4}),
	})
	if len(out["phases"].([]any)) != 2 {
		t.Fatal("pending phase not omitted")
	}
	p0, p1 := ph(out, 0), ph(out, 1)
	if p0["title"] != "Plan" || p0["endedAt"].(float64) != T0+500 || p0["agents"].(int) != 1 || p0["apiEquivalentUsd"].(float64) != 0.25 {
		t.Fatalf("%v", p0)
	}
	if p1["title"] != "Build" || p1["apiEquivalentUsd"] != nil || p1["unpricedCalls"].(int) != 1 {
		t.Fatalf("%v", p1)
	}
	if out["totalDurationMs"].(float64) != 800 {
		t.Fatal("total")
	}
}
