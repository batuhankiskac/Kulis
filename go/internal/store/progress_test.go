package store

import (
	"fmt"
	"regexp"
	"strings"
	"testing"

	"kulis/internal/event"
)

var pn int

func mkP(redact func(string) string) *Store {
	return New(Options{Now: func() float64 { return T0 + 5000 }, Cfg: cfgStore, Redact: redact})
}
func psess(id string) E {
	return ev(id, T0, "session", nokey(), cwd("/fake/proj"), model("m1"), provider("anthropic"), title("t"))
}
func planEv(id string, p *event.Plan) E {
	pn++
	return ev(id, T0+10+float64(pn), "tool", nokey(), tool("TodoWrite", ""), plan(p))
}
func agentEv(id, callID, name string) E {
	pn++
	return ev(id, T0+10+float64(pn), "tool", nokey(), call(callID), tool(name, "sub"))
}
func resultEv(id, callID string) E {
	pn++
	return ev(id, T0+10+float64(pn), "progress", nokey(), call(callID))
}
func replace(steps ...event.PlanStep) *event.Plan {
	return &event.Plan{Source: "tasks", Op: "replace", Steps: steps, HasSteps: true}
}
func st_(txt, status string) event.PlanStep { return event.PlanStep{Text: txt, Status: status} }

func progJSON(t *testing.T, s *Store, id string) string {
	t.Helper()
	if s.Get(id).Progress == nil {
		return ""
	}
	return js(t, s.Get(id).Progress)
}

func TestProgressAbsent(t *testing.T) {
	s := mkP(nil)
	ap(s, psess("a"), ev("a", T0+1, "message", nokey(), text("hi")), agentEv("a", "c0", "Read"))
	ok(t, s.Get("a").Progress == nil)
	ap(s, planEv("a", replace()))
	ok(t, s.Get("a").Progress == nil)
	ok(t, s.Get("a").ProgressView() == nil)
}

func TestProgressTasksReplace(t *testing.T) {
	s := mkP(nil)
	ap(s, psess("a"), planEv("a", replace(st_("one", "completed"), st_("two", "in_progress"), st_("three", "pending"))))
	eq(t, progJSON(t, s, "a"), `{"done":1,"total":3,"current":"two","source":"tasks","subagents":{"running":0,"finished":0},"steps":[{"text":"one","status":"completed"},{"text":"two","status":"in_progress"},{"text":"three","status":"pending"}]}`)
	v := s.Get("a").ProgressView()
	eq(t, v["done"].(int), 1)
	eq(t, v["current"].(string), "two")
}

func TestProgressLaterReplace(t *testing.T) {
	s := mkP(nil)
	ap(s, psess("a"), planEv("a", replace(st_("old", "pending"))), planEv("a", replace(st_("x", "completed"), st_("y", "completed"))))
	p := s.Get("a").Progress
	eq(t, *p.Total, 2)
	eq(t, *p.Done, 2)
}

func TestProgressUpsert(t *testing.T) {
	s := mkP(nil)
	up := func(id, txt, status string) *event.Plan {
		return &event.Plan{Source: "tasks", Op: "upsert", Steps: []event.PlanStep{{ID: id, Text: txt, Status: status}}}
	}
	ap(s, psess("a"), planEv("a", up("1", "first", "pending")), planEv("a", up("2", "second", "pending")), planEv("a", up("1", "first", "completed")))
	p := s.Get("a").Progress
	eq(t, *p.Total, 2)
	eq(t, *p.Done, 1)
	eq(t, p.Steps[0].Status+","+p.Steps[1].Status, "completed,pending")
	// deleted removes; update-only never adds
	ap(s, planEv("a", &event.Plan{Source: "tasks", Op: "upsert", Steps: []event.PlanStep{{ID: "2", Status: "deleted"}, {ID: "9", Text: "x", Update: true}}}))
	eq(t, *s.Get("a").Progress.Total, 1)
}

func TestProgressAdvanceFinish(t *testing.T) {
	s := mkP(nil)
	ap(s, psess("a"), planEv("a", replace(st_("one", "in_progress"), st_("two", "pending"), st_("three", "pending"))), planEv("a", &event.Plan{Source: "tasks", Op: "advance"}))
	p := s.Get("a").Progress
	eq(t, *p.Done, 1)
	eq(t, *p.Current, "two")
	ap(s, planEv("a", &event.Plan{Source: "tasks", Op: "advance", Done: []int{2, 99, 0}, Start: 3}))
	eq(t, *s.Get("a").Progress.Current, "three")
	ap(s, planEv("a", &event.Plan{Source: "tasks", Op: "finish"}))
	p = s.Get("a").Progress
	eq(t, *p.Done, 3)
	eq(t, *p.Total, 3)
}

var PH = []string{"Scout", "Build", "Review"}

func phases(id, runID string) E {
	return planEv(id, &event.Plan{Source: "workflow", Op: "phase", RunID: runID, Phases: PH, HasPhases: true})
}
func jr(id string, j event.Journal, runID string) E {
	return planEv(id, &event.Plan{Source: "workflow", Op: "phase", RunID: runID, Journal: &j})
}

func TestProgressWorkflow(t *testing.T) {
	s := mkP(nil)
	ap(s, psess("a"), phases("a", "r1"), jr("a", event.Journal{Type: "launched"}, "r1"),
		jr("a", event.Journal{Type: "started", Phase: "Scout", Label: "l1", AgentID: "g1"}, "r1"),
		jr("a", event.Journal{Type: "started", Phase: "Scout", Label: "l2", AgentID: "g2"}, "r1"),
		jr("a", event.Journal{Type: "result", AgentID: "g1"}, "r1"),
		jr("a", event.Journal{Type: "started", Phase: "Build", Label: "l3", AgentID: "g3"}, "r1"))
	eq(t, progJSON(t, s, "a"), `{"done":1,"total":3,"current":"Build","source":"workflow","subagents":{"running":2,"finished":1}}`)
}

func TestProgressWorkflowNoMeta(t *testing.T) {
	s := mkP(nil)
	ap(s, psess("a"), jr("a", event.Journal{Type: "started", Phase: "Scout", AgentID: "g1"}, "r1"),
		jr("a", event.Journal{Type: "started", Phase: "Scout", AgentID: "g2"}, "r1"), jr("a", event.Journal{Type: "result", AgentID: "g1"}, "r1"))
	eq(t, progJSON(t, s, "a"), `{"done":null,"total":null,"current":"Scout","source":"workflow","subagents":{"running":1,"finished":1}}`)
}

func TestProgressWorkflowWins(t *testing.T) {
	s := mkP(nil)
	ap(s, psess("a"), planEv("a", replace(st_("t1", "completed"), st_("t2", "pending"))), phases("a", "r1"),
		jr("a", event.Journal{Type: "started", Phase: "Review", AgentID: "g1"}, "r1"))
	p := s.Get("a").Progress
	eq(t, p.Source, "workflow")
	eq(t, *p.Total, 3)
	eq(t, *p.Done, 2)
	eq(t, p.Steps[0].Text+p.Steps[1].Text, "t1t2")
	// a finished session shows no running subagents / workflow
	s.Tick(T0+2_000_000, nil)
	s.Tick(T0+2_100_000, nil)
	eq(t, s.Get("a").Status, "finished")
	eq(t, s.Get("a").Progress.Source, "tasks")
}

func TestProgressAgents(t *testing.T) {
	s := mkP(nil)
	ap(s, psess("a"), agentEv("a", "c1", "Agent"), agentEv("a", "c2", "Task"), agentEv("a", "c3", "Bash"))
	p := s.Get("a").Progress
	eq(t, p.Source, "agents")
	eq(t, p.Subagents, Subagents{2, 0})
	ok(t, p.Total == nil)
	ap(s, resultEv("a", "c1"), resultEv("a", "zzz"))
	eq(t, s.Get("a").Progress.Subagents, Subagents{1, 1})
	ap(s, agentEv("a", "c2", "Task"), resultEv("a", "c1"))
	eq(t, s.Get("a").Progress.Subagents, Subagents{1, 1})
}

func TestProgressNoPercent(t *testing.T) {
	s := mkP(nil)
	ap(s, psess("a"), psess("b"), planEv("a", replace(st_("x", "completed"), st_("y", "pending"))), agentEv("a", "c1", "Agent"))
	txt := progJSON(t, s, "a")
	ok(t, !regexp.MustCompile(`(?i)pct|percent|ratio|fraction`).MatchString(txt) && !strings.Contains(txt, "%"))
	ok(t, s.Get("b").Progress == nil)
}

func TestProgressRedact(t *testing.T) {
	s := mkP(func(x string) string { return strings.ReplaceAll(x, "TOPSECRET", "[x]") })
	ap(s, psess("a"), planEv("a", replace(st_("deploy TOPSECRET now", "in_progress"))),
		planEv("a", &event.Plan{Source: "workflow", Op: "phase", RunID: "r", Phases: []string{"Phase TOPSECRET"}, HasPhases: true}),
		jr("a", event.Journal{Type: "started", Phase: "Phase TOPSECRET", AgentID: "g"}, "r"))
	txt := progJSON(t, s, "a")
	ok(t, !strings.Contains(txt, "TOPSECRET") && strings.Contains(txt, "[x]"), txt)
	// a panicking redactor yields empty text (dropped), never a crash
	s2 := mkP(func(string) string { panic("boom") })
	ap(s2, psess("a"), planEv("a", replace(st_("x", "pending"))))
	ok(t, s2.Get("a").Progress == nil)
}

func TestProgressIdentityRedact(t *testing.T) {
	s := mkP(nil)
	ap(s, psess("a"), planEv("a", replace(st_("plain text", "pending"))))
	eq(t, s.Get("a").Progress.Steps[0].Text, "plain text")
}

func TestProgressCaps(t *testing.T) {
	s := mkP(nil)
	evs := []E{psess("a")}
	for i := 0; i < 300; i++ {
		evs = append(evs, planEv("a", &event.Plan{Source: "tasks", Op: "upsert", Steps: []event.PlanStep{{ID: fmt.Sprint(i), Text: fmt.Sprintf("task %d", i), Status: "pending"}}}))
	}
	s.Apply(evs)
	p := s.Get("a").Progress
	ok(t, *p.Total <= 200 && len(p.Steps) <= 50)
	_ = js(t, s.Snapshot())
}

func TestProgressMalformed(t *testing.T) {
	s := mkP(nil)
	ap(s, psess("a"), planEv("a", replace(st_("x", "pending"))))
	ok(t, strings.Contains(js(t, s.Snapshot()), `"progress"`))
	ap(s, planEv("a", nil), planEv("a", &event.Plan{}), planEv("a", &event.Plan{Source: "tasks", Op: "bogus"}),
		planEv("a", &event.Plan{Source: "tasks", Op: "replace"}), planEv("a", &event.Plan{Source: "workflow", Op: "phase", Journal: &event.Journal{Type: "started"}}))
}
