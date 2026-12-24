package app

import (
	"reflect"
	"strings"
	"testing"

	"kulis/internal/event"
	kextras "kulis/internal/extras"
	"kulis/internal/jsx"
	knet "kulis/internal/net"
)

// feedEveryPart gives one session something of every kind that a part of the app remembers. Every name carries zzmarker.
func feedEveryPart(t *testing.T, a *App, sid string) {
	t.Helper()
	now := jsx.NowMs()
	ok, st := false, 500
	mk := func(ev event.Event, key string, back float64) event.Event {
		ev.Key, ev.Harness, ev.SessionID, ev.Ts = sid+":"+key, "claude", sid, now-back
		return ev
	}
	journal := func(typ string) *event.Plan {
		return &event.Plan{Source: "workflow", Op: "phase", RunID: "zzmarker-run", Journal: &event.Journal{Type: typ, Phase: "zzmarker-phase", Label: "zzmarker-agent", AgentID: "g1"}}
	}
	evs := []event.Event{
		mk(event.Event{Type: "session", Cwd: "/w/zzmarker-project", Branch: "zzmarker-branch", Title: "zzmarker title"}, "s", 90000),
		mk(event.Event{Type: "message", Role: "user", Text: "zzmarker please"}, "m", 89000),
		mk(event.Event{Type: "plan", Plan: journal("started")}, "p", 88000),
		mk(event.Event{Type: "tool", CallID: "c1", Tool: &event.Tool{Name: "mcp__zzmarker__query", Summary: "zzmarker", Files: []string{"/w/zzmarker-project/shared.go"}}}, "t1", 80000),
		mk(event.Event{Type: "tool_result", CallID: "c1", OK: &ok}, "r1", 79000),
		mk(event.Event{Type: "tool", CallID: "c2", Tool: &event.Tool{Name: "Bash", Summary: "npm test zzmarker"}}, "t2", 70000),
		mk(event.Event{Type: "tool_result", CallID: "c2", OK: &ok}, "r2", 69000),
		mk(event.Event{Type: "tool_error", Text: "zzmarker failed", Sig: "abc"}, "e", 68000),
		mk(event.Event{Type: "usage", Model: "zzmarker-model", Provider: "zzmarker-prov", Tokens: &event.Tokens{In: 10, Out: 5}, ErrorStatus: &st, ErrorText: "zzmarker overloaded", StopReason: "error"}, "u", 60000),
		mk(event.Event{Type: "message", Role: "assistant", Text: "zzmarker?", StopReason: "end_turn"}, "a", 50000),
	}
	a.ingestLocked(evs)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.tickOnce(false, 0)
	a.x.feed.Observe(a.store.List(), jsx.NowMs())
	a.refreshInsightFlags()
}

// A dropped session is in no answer and not in the written history, whichever of the two reasons it was dropped for.
func TestDroppedSessionLeavesNoTrace(t *testing.T) {
	a := startHidden(t, `{"projects":["unrelated"]}`) // some parts only remember their sessions while hidden.json is in use
	a.mu.Lock()
	a.lw.openrouter = kextras.NewOpenRouterPrices(func(string, knet.Options) knet.Result { return knet.Result{Kind: "network"} }, jsx.NowMs, nil)
	a.mu.Unlock()
	feedEveryPart(t, a, "hid-c1")
	for _, p := range []string{"/api/snapshot", "/api/waiting", "/api/tools", "/api/tests", "/api/waste", "/api/today", "/api/runs",
		"/api/archive", "/api/replay", "/api/search?q=zzmarker", "/api/session?id=hid-c1", "/api/pricing", "/api/projects?range=all"} {
		if b := jsonStr(getJSON(t, a.Port(), p)); !strings.Contains(b, "zzmarker") && !strings.Contains(b, "hid-c1") {
			t.Errorf("test setup: %s does not name the session: %.300s", p, b)
		}
	}
	a.mu.Lock()
	a.dropSession("hid-c1")
	a.mu.Unlock()
	assertNoTrace(t, a, "zzmarker", "hid-c1")
}

// Every part that can forget a session is asked to.
func TestEverySessionPartIsListed(t *testing.T) {
	a := startHidden(t, `{}`)
	listed := map[any]bool{}
	for _, p := range a.perSession {
		listed[reflect.TypeOf(p)] = true
	}
	want := reflect.TypeOf((*sessionForgetter)(nil)).Elem()
	for _, holder := range []any{*a.x, a} {
		v := reflect.Indirect(reflect.ValueOf(holder))
		for i := range v.NumField() {
			f := v.Type().Field(i)
			if f.Type.Implements(want) && !listed[f.Type] {
				t.Errorf("%s can forget a session and is not in sessionParts", f.Name)
			}
		}
	}
}

// A start without a transcript that ends must not leave an episode in the waiting room under an id that is gone.
func TestFinishedPendingStartLeavesNoTrace(t *testing.T) {
	a := startHidden(t, `{"projects":["unrelated"]}`)
	id := "omp:start:1:1"
	a.mu.Lock()
	a.pendingLive[id] = 1
	a.mu.Unlock()
	feedEveryPart(t, a, id)
	a.mu.Lock()
	a.tickOnce(false, 0) // the registry does not report that process
	left := a.store.Get(id) != nil
	a.mu.Unlock()
	if left {
		t.Fatal("the start is still listed")
	}
	assertNoTrace(t, a, id, "zzmarker")
}
