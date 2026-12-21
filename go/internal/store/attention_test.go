package store

import (
	"fmt"
	"testing"
)

var cfgA = Config{IdleMs: 90 * S, FinishMs: 300 * S, GraceMs: 20 * S, PermissionMs: 45 * S, StallMs: 600 * S, SpawnWindowMs: 120 * S}

func mkA() *Store { return mkAt(T0, cfgA) }

func sess(id string, ts float64, o ...opt) E {
	return ev(id, ts, "session", append([]opt{cwd("/fake/p")}, o...)...)
}
func toolEv(id string, ts float64, name string, o ...opt) E {
	return ev(id, ts, "tool", append([]opt{tool(name, "")}, o...)...)
}
func spawnEv(id string, ts float64, hn string, o ...opt) E {
	return ev(id, ts, "spawn", append([]opt{spawnOf(hn)}, o...)...)
}
func msgEv(id string, ts float64, o ...opt) E {
	return ev(id, ts, "message", append([]opt{text("hello")}, o...)...)
}
func usage(id string, ts float64, o ...opt) E {
	return ev(id, ts, "usage", append([]opt{toks(1, 1, 0, 0)}, o...)...)
}
func prog(id string, ts float64, o ...opt) E { return ev(id, ts, "progress", o...) }

func TestSpawnAdopts(t *testing.T) {
	s := mkA()
	ap(s, sess("P", T0), spawnEv("P", T0+10*S, "omp"))
	ap(s, sess("C", T0+12*S, h("omp")))
	eq(t, s.Get("C").ParentID, "P")
	eq(t, s.Get("C").InferredParent, true)
	eq(t, fmt.Sprint(s.Get("P").Children), "[C]")
}

func TestSpawnWindow(t *testing.T) {
	s := mkA()
	ap(s, sess("C", T0+30*S, h("omp")), sess("LATE", T0+10*MIN, h("omp")), sess("EARLY", T0-10*S, h("omp")))
	ap(s, sess("P", T0), spawnEv("P", T0+5*S, "omp"))
	eq(t, s.Get("C").ParentID, "P")
	eq(t, s.Get("LATE").ParentID, "")
	eq(t, s.Get("EARLY").ParentID, "")
}

func TestSpawnIdempotentOne(t *testing.T) {
	s := mkA()
	batch := []E{sess("P", T0), spawnEv("P", T0+S, "omp", key("sp1")), sess("C1", T0+2*S, h("omp")), sess("C2", T0+3*S, h("omp"))}
	s.Apply(batch)
	s.Apply(batch)
	eq(t, s.Get("C1").ParentID, "P")
	eq(t, s.Get("C2").ParentID, "")
	eq(t, fmt.Sprint(s.Get("P").Children), "[C1]")
}

func TestSpawnTwoInOrder(t *testing.T) {
	s := mkA()
	ap(s, sess("P", T0), spawnEv("P", T0+S, "omp"), spawnEv("P", T0+20*S, "omp"))
	ap(s, sess("B", T0+22*S, h("omp")), sess("A", T0+3*S, h("omp")))
	eq(t, s.Get("A").ParentID, "P")
	eq(t, s.Get("B").ParentID, "P")
}

func TestSpawnNoSelfAncestorOrParented(t *testing.T) {
	s := mkA()
	ap(s, sess("R", T0, h("omp")), sess("K", T0+S, parent("R", false)), spawnEv("K", T0+S, "omp"))
	eq(t, s.Get("R").ParentID, "")
	ap(s, sess("SELF", T0+5*S), spawnEv("SELF", T0+5*S, "claude"))
	eq(t, s.Get("SELF").ParentID, "")
	ap(s, sess("X", T0+6*S, h("omp"), parent("OTHER", false)))
	eq(t, s.Get("X").ParentID, "OTHER")
	eq(t, s.Get("X").InferredParent, false)
}

func TestSpawnDefiniteOverrides(t *testing.T) {
	s := mkA()
	ap(s, sess("P", T0), spawnEv("P", T0, "omp"), sess("C", T0+S, h("omp")))
	eq(t, s.Get("C").ParentID, "P")
	ap(s, sess("Q", T0), msgEv("C", T0+2*S, h("omp"), parent("Q", false)))
	eq(t, s.Get("C").ParentID, "Q")
	eq(t, s.Get("C").InferredParent, false)
	eq(t, len(s.Get("P").Children), 0)
}

func TestExitMarker(t *testing.T) {
	s := mkA()
	ap(s, sess("A", T0), msgEv("A", T0+S))
	s.Tick(T0+2*S, nil)
	ap(s, ev("A", T0+3*S, "exit"))
	eq(t, s.Detail("A").Exited, true)
	eq(t, len(s.Tick(T0+4*S, nil)), 0)
	eq(t, s.Get("A").Status, "idle")
	tr := s.Tick(T0+4*S+cfgA.GraceMs, nil)
	eq(t, s.Get("A").Status, "finished")
	eq(t, len(tr), 1)
	eq(t, tr[0].To, "finished")
	eq(t, tr[0].MidTurn, false)
}

func TestExitRevive(t *testing.T) {
	s := mkA()
	ap(s, sess("A", T0), ev("A", T0+S, "exit"))
	s.Tick(T0+2*S, nil)
	s.Tick(T0+30*S, nil)
	eq(t, s.Get("A").Status, "finished")
	ap(s, msgEv("A", T0+40*S))
	eq(t, s.Detail("A").Exited, false)
	s.Tick(T0+41*S, nil)
	eq(t, s.Get("A").Status, "running")
}

func TestMidTurnEvidence(t *testing.T) {
	s := mkA()
	ap(s, sess("NS", T0), msgEv("NS", T0+S))
	ap(s, sess("MT", T0), usage("MT", T0+S, stop("tool_use")))
	ap(s, sess("OK", T0), usage("OK", T0+S, stop("end_turn")))
	s.Tick(T0+2*S, nil)
	s.Tick(T0+400*S, nil)
	by := map[string]bool{}
	for _, x := range finished(s.Tick(T0+400*S+cfgA.GraceMs, nil)) {
		by[x.ID] = x.MidTurn
	}
	eq(t, fmt.Sprint(by), "map[MT:true NS:false OK:false]")
}

func TestOrchestratingParent(t *testing.T) {
	s := mkA()
	ap(s, sess("P", T0), msgEv("P", T0+S), sess("C", T0+2*S, parent("P", false)))
	for x := 10.0; x <= 600; x += 10 {
		ap(s, msgEv("C", T0+x*S))
		s.Tick(T0+x*S+1, nil)
	}
	eq(t, s.Get("C").Status, "running")
	eq(t, s.Get("P").Status, "running")
	ok(t, s.Get("P").Attention == nil)
	end := T0 + 600*S
	s.Tick(end+400*S, nil)
	s.Tick(end+400*S+1, nil)
	s.Tick(end+400*S+cfgA.GraceMs+2, nil)
	s.Tick(end+400*S+cfgA.GraceMs+3, nil)
	eq(t, s.Get("C").Status, "finished")
	eq(t, s.Get("P").Status, "finished")
}

func TestAttentionInput(t *testing.T) {
	s := mkA()
	ap(s, sess("A", T0), msgEv("A", T0+S), sess("SUB", T0, parent("A", false)), usage("SUB", T0+S, stop("end_turn")))
	s.Tick(T0+2*S, nil)
	ap(s, usage("A", T0+3*S, stop("end_turn")))
	eq(t, len(attn(s.Tick(T0+4*S, nil))), 0, "held for graceMs")
	eq(t, js(t, s.Get("A").Attention), fmt.Sprintf(`{"kind":"input","since":%d}`, int64(T0+3*S)))
	ok(t, s.Get("SUB").Attention == nil)
	tr := attn(s.Tick(T0+3*S+cfgA.GraceMs, nil))
	eq(t, len(tr), 1)
	eq(t, tr[0].Kind, "input")
	eq(t, tr[0].IsRoot, true)
	eq(t, tr[0].LastActivityAt, T0+3*S)
	eq(t, len(attn(s.Tick(T0+60*S, nil))), 0, "once only")
}

func TestAttentionQuickReply(t *testing.T) {
	s := mkA()
	ap(s, sess("A", T0), msgEv("A", T0+S))
	s.Tick(T0+2*S, nil)
	ap(s, usage("A", T0+3*S, stop("end_turn")))
	s.Tick(T0+5*S, nil)
	ap(s, msgEv("A", T0+10*S, role("user")))
	eq(t, len(attn(s.Tick(T0+30*S, nil))), 0)
	ok(t, s.Get("A").Attention == nil)
}

func TestAttentionPermission(t *testing.T) {
	s := mkA()
	ap(s, sess("P", T0, h("omp")), toolEv("P", T0+S, "read", h("omp")), prog("P", T0+2*S, h("omp"), started()), prog("P", T0+3*S, h("omp")))
	ap(s, toolEv("P", T0+4*S, "bash", h("omp")))
	ap(s, sess("Q", T0), toolEv("Q", T0+4*S, "Bash"))
	hints := alive("P", "Q")
	s.Tick(T0+5*S, hints)
	ok(t, s.Get("P").Attention == nil)
	tr := attn(s.Tick(T0+4*S+cfgA.PermissionMs, hints))
	eq(t, *s.Get("P").Attention, Attention{Kind: "permission", Since: T0 + 4*S, Tool: "bash"})
	eq(t, s.Get("Q").Attention.Kind, "tool-quiet")
	eq(t, len(tr), 1)
	eq(t, tr[0].ID+" "+tr[0].Kind+" "+tr[0].Tool, "P permission bash")
	eq(t, len(attn(s.Tick(T0+4*S+cfgA.PermissionMs+S, hints))), 0)
	ap(s, prog("P", T0+70*S, h("omp"), started()))
	s.Tick(T0+71*S, hints)
	ok(t, s.Get("P").Attention == nil)
}

func TestAttentionStalled(t *testing.T) {
	s := mkA()
	ap(s, sess("A", T0), msgEv("A", T0+S, role("user")))
	ap(s, sess("L", T0), toolEv("L", T0+S, "Task"))
	hints := alive("A", "L")
	s.Tick(T0+2*S, hints)
	s.Tick(T0+300*S, hints)
	ok(t, s.Get("A").Attention == nil)
	tr := attn(s.Tick(T0+S+cfgA.StallMs, hints))
	eq(t, *s.Get("A").Attention, Attention{Kind: "stalled", Since: T0 + S})
	ok(t, s.Get("L").Attention == nil)
	eq(t, len(tr), 1)
	eq(t, tr[0].ID+tr[0].Kind, "Astalled")
}

func TestAttentionOldNoTransitions(t *testing.T) {
	s := mkA()
	ap(s, sess("OLD", T0), usage("OLD", T0+S, stop("end_turn")))
	tr := attn(s.Tick(T0+30*S, nil))
	eq(t, s.Get("OLD").Attention.Kind, "input")
	eq(t, len(tr), 0)
}

func TestDetail(t *testing.T) {
	s := mkA()
	batch := []E{sess("A", T0), msgEv("A", T0+S, role("user"), text("do it")), msgEv("A", T0+2*S, role("assistant"), text("ok")), ev("A", T0+3*S, "tool", tool("Bash", "npm test"))}
	s.Apply(batch)
	s.Apply(batch)
	d := s.Detail("A")
	var got []string
	for _, x := range d.Timeline {
		got = append(got, x.Type+"|"+x.Text)
	}
	eq(t, fmt.Sprint(got), "[user|do it message|ok tool|Bash npm test]")
	eq(t, js(t, d.Timeline[0]), fmt.Sprintf(`{"ts":%d,"type":"user","text":"do it","key":"%s"}`, int64(T0+S), d.Timeline[0].Key))
	eq(t, *d.PendingTool, PendingTool{Name: "Bash", Since: T0 + 3*S})
	eq(t, d.Exited, false)
	ok(t, s.Detail("nope") == nil)
	ap(s, prog("A", T0+4*S))
	ok(t, s.Detail("A").PendingTool == nil)
}

func TestLiveQuietNoStuckInput(t *testing.T) {
	s := mkA()
	ap(s, sess("L", T0), msgEv("L", T0+S), usage("L", T0+2*S, stop("end_turn")))
	wh := hintMap("L", bp(true), "waiting")
	last := s.Get("L").LastActivityAt
	s.Tick(last+30*S, wh)
	eq(t, attKind(s.Get("L")), "input")
	eq(t, s.Get("L").Status, "waiting")
	tr := s.Tick(last+cfgA.FinishMs+S, wh)
	fin := finished(tr)
	ok(t, len(fin) == 1 && fin[0].ID == "L")
	ok(t, s.Get("L").Attention == nil)
	eq(t, s.Get("L").Status, "idle")
	ap(s, msgEv("L", last+cfgA.FinishMs+10*S), usage("L", last+cfgA.FinishMs+11*S, stop("end_turn")))
	s.Tick(last+cfgA.FinishMs+12*S, wh)
	eq(t, attKind(s.Get("L")), "input")
}

func TestOpenCLINotStalled(t *testing.T) {
	s := mkA()
	ap(s, sess("W", T0), msgEv("W", T0+S), usage("W", T0+2*S, stop("end_turn")))
	open := hintMap("W", bp(true), "waiting")
	s.Tick(T0+3*S, open)
	eq(t, attKind(s.Get("W")), "input")
	s.Tick(T0+2*S+cfgA.StallMs, open)
	ok(t, s.Get("W").Attention == nil)
	s.Tick(T0+45*60*MIN, open)
	ok(t, s.Get("W").Attention == nil)
	eq(t, s.Get("W").Status, "idle")
}

func TestPendingHoldStall(t *testing.T) {
	c := cfgA
	c.PendingHoldMs = 1800 * S
	s := mkAt(T0, c)
	ap(s, sess("X", T0), toolEv("X", T0+S, "Bash"))
	open := hintMap("X", bp(true), "")
	s.Tick(T0+2*S, open)
	s.Tick(T0+S+cfgA.StallMs, open)
	eq(t, attKind(s.Get("X")), "stalled")
	s.Tick(T0+S+1800*S, open)
	ok(t, s.Get("X").Attention == nil)
}
