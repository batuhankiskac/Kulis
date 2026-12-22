package toolhealth

import (
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"

	"kulis/internal/event"
)

func tool(key, name string, ts float64, callID string) *event.Event {
	return &event.Event{Type: "tool", Key: key, SessionID: "s1", CallID: callID, Ts: ts, Tool: &event.Tool{Name: name}}
}

func result(key string, ts float64, callID string, ok bool) *event.Event {
	return &event.Event{Type: "tool_result", Key: key, SessionID: "s1", CallID: callID, Ts: ts, OK: event.B(ok)}
}

func errorEv(key string, ts float64, callID string) *event.Event {
	return &event.Event{Type: "tool_error", Key: key, SessionID: "s1", CallID: callID, Ts: ts}
}

func num(v float64) *float64 { return &v }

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

func findTool(s map[string]any, name string) map[string]any {
	for _, r := range s["tools"].([]any) {
		if m := r.(map[string]any); m["name"] == name {
			return m
		}
	}
	return nil
}

func findMcp(s map[string]any, server string) map[string]any {
	for _, r := range s["mcp"].([]any) {
		if m := r.(map[string]any); m["server"] == server {
			return m
		}
	}
	return nil
}

func TestClassifyTool(t *testing.T) {
	cases := map[string]Class{
		"Bash":                        {"Bash", ""},
		"mcp__github__create_issue":   {"mcp__github__create_issue", "github"},
		" mcp__my_server__do__thing ": {"mcp__my_server__do__thing", "my_server"},
		"mcp__server__":               {"mcp__server__", ""},
		"mcp____tool":                 {"mcp____tool", ""},
		"":                            {},
	}
	for in, want := range cases {
		if got := ClassifyTool(in); got != want {
			t.Fatalf("%q: %+v want %+v", in, got, want)
		}
	}
	c := ClassifyTool("mcp__" + strings.Repeat("s", 200) + "__" + strings.Repeat("t", 200))
	if len(c.Name) != 120 || len(c.Mcp) != 80 {
		t.Fatal("clip")
	}
}

func TestIdentityAndDedupe(t *testing.T) {
	th := New(Options{Now: func() float64 { return 9999 }})
	th.Observe(tool("k1", "Bash", 1000, "c1"))
	th.Observe(tool("k1", "Bash", 1000, "c1"))
	th.Observe(result("r1", 1100, "c1", true))
	th.Observe(result("r1", 1100, "c1", true))
	th.Observe(tool("k2", "Bash", 1200, "c2"))
	th.Observe(result("r2", 1600, "c2", false))
	th.Observe(tool("k3", "Read", 1300, "c3"))
	th.Observe(result("r3", 1500, "c3", true))
	s := th.Snapshot(5000)
	eqJSON(t, s["generatedAt"], 5000, "generatedAt")
	eqJSON(t, s["totals"], map[string]any{"calls": 3, "errors": 1, "latencySamples": 3}, "totals")
	eqJSON(t, findTool(s, "Bash"), map[string]any{"name": "Bash", "mcp": nil, "calls": 2, "errors": 1, "errorRate": 0.5,
		"p50Ms": 100, "p95Ms": 400, "latencySamples": 2, "lastTs": 1600, "lastErrorAt": 1600}, "bash")
	read := findTool(s, "Read")
	eqJSON(t, []any{read["calls"], read["errorRate"], read["p50Ms"], read["p95Ms"], read["lastErrorAt"]}, []any{1, 0, 200, 200, nil}, "read")
	eqJSON(t, []any{s["tools"].([]any)[0].(map[string]any)["name"], s["tools"].([]any)[1].(map[string]any)["name"]}, []any{"Bash", "Read"}, "order")
	if len(s["mcp"].([]any)) != 0 {
		t.Fatal("mcp")
	}
	th2 := New(Options{Now: func() float64 { return 7777 }})
	eqJSON(t, th2.Snapshot(math.NaN())["generatedAt"], 7777, "default generatedAt")
}

func TestLatencyQuantiles(t *testing.T) {
	th := New(Options{})
	for i, d := range []float64{100, 200, 300, 400} {
		c := "c" + string(rune('0'+i))
		th.Observe(tool("t"+c, "Bash", 1000+float64(i)*1000, c))
		th.Observe(result("r"+c, 1000+float64(i)*1000+d, c, true))
	}
	th.Observe(tool("t-long", "Bash", 1000, "c-long"))
	th.Observe(result("r-long", 1000+25*3600_000, "c-long", true))
	th.Observe(tool("t-neg", "Bash", 2000, "c-neg"))
	th.Observe(result("r-neg", 1500, "c-neg", true))
	row := findTool(th.Snapshot(0), "Bash")
	eqJSON(t, []any{row["latencySamples"], row["p50Ms"], row["p95Ms"]}, []any{5, 200, 400}, "quantiles")
}

func TestMcpRollup(t *testing.T) {
	th := New(Options{})
	th.Observe(tool("k1", "mcp__github__list_issues", 1000, "c1"))
	th.Observe(result("r1", 1100, "c1", true))
	th.Observe(tool("k2", "mcp__github__create_issue", 1200, "c2"))
	th.Observe(result("r2", 1500, "c2", false))
	th.Observe(tool("k3", "mcp__slack__post", 1300, "c3"))
	th.Observe(result("r3", 1400, "c3", true))
	th.Observe(tool("k4", "mcp__slack__post", 1600, "c4"))
	th.Observe(result("r4", 1700, "c4", true))
	s := th.Snapshot(0)
	eqJSON(t, findMcp(s, "github"), map[string]any{"server": "github", "calls": 2, "errors": 1, "errorRate": 0.5, "p50Ms": 100,
		"p95Ms": 300, "latencySamples": 2, "tools": 2, "lastTs": 1500, "lastErrorAt": 1500}, "github")
	sl := findMcp(s, "slack")
	eqJSON(t, []any{sl["tools"], sl["calls"], sl["latencySamples"], sl["p50Ms"], sl["p95Ms"]}, []any{1, 2, 2, 100, 100}, "slack")
	if s["mcp"].([]any)[0].(map[string]any)["server"] != "github" {
		t.Fatal("mcp order")
	}
	if findTool(s, "mcp__github__create_issue")["mcp"] != "github" {
		t.Fatal("tool mcp")
	}
}

func TestToolErrorFallback(t *testing.T) {
	th := New(Options{})
	th.Observe(tool("a1", "Bash", 100, "c1"))
	th.Observe(errorEv("a2", 150, "c1"))
	th.Observe(result("a3", 200, "c1", false))
	th.Observe(tool("b1", "Bash", 300, "c2"))
	th.Observe(result("b2", 400, "c2", true))
	th.Observe(errorEv("b3", 450, "c2"))
	th.Observe(tool("c1", "Bash", 500, "c3"))
	th.Observe(errorEv("c2", 550, "c3"))
	th.Observe(result("c3", 600, "c3", true))
	row := findTool(th.Snapshot(0), "Bash")
	eqJSON(t, []any{row["calls"], row["errors"], row["errorRate"], row["lastErrorAt"], row["latencySamples"]}, []any{3, 1, 1.0 / 3, 150, 3}, "fallback")
	th.Observe(tool("d1", "Bash", 700, "c4"))
	th.Observe(errorEv("d2", 750, "c4"))
	row = findTool(th.Snapshot(0), "Bash")
	eqJSON(t, []any{row["calls"], row["errors"], row["lastErrorAt"]}, []any{4, 2, 750}, "pending error")
	th.Observe(errorEv("d3", 760, "c-missing"))
	eqJSON(t, findTool(th.Snapshot(0), "Bash")["errors"], 2, "unmatched")
}

func TestMalformed(t *testing.T) {
	th := New(Options{Now: func() float64 { return 1234 }})
	bad := []*event.Event{nil, {}, {Type: "unknown", Key: "u1"}, {Type: "tool", Key: "m1"}, {Type: "tool", Key: "m3", Tool: &event.Tool{}},
		{Type: "tool", Key: "m4", Tool: &event.Tool{Name: "Bash"}, Ts: math.NaN()},
		{Type: "tool_result", Key: "m5", Ts: math.NaN()}, {Type: "tool_error", Key: "m6"},
		{Type: "tool", Tool: &event.Tool{Name: "X"}, Ts: 1}}
	for _, ev := range bad {
		th.Observe(ev)
	}
	if n := len(th.Snapshot(0)["tools"].([]any)); n != 2 {
		t.Fatalf("tools %d", n)
	}
	th.Observe(tool("r1", "Bash", 10, "c"))
	th.Observe(&event.Event{Type: "tool_result", Key: "r2", Ts: 20, CallID: "c", OK: event.B(true)})
	s := th.Snapshot(math.NaN())
	eqJSON(t, s["generatedAt"], 1234, "generatedAt")
	if _, err := json.Marshal(s); err != nil {
		t.Fatal(err)
	}
	if len(s) != 4 {
		t.Fatal("keys")
	}
}

func TestCaps(t *testing.T) {
	th := New(Options{MaxTools: num(2), MaxMcp: num(1), MaxPending: num(1), MaxSeen: num(1)})
	th.Observe(tool("k1", "A", 100, "c1"))
	th.Observe(tool("k1", "A", 100, "c1"))
	th.Observe(tool("k2", "B", 200, "c2"))
	th.Observe(tool("k3", "C", 300, "c3"))
	th.Observe(tool("k1", "A", 400, "c4"))
	s := th.Snapshot(0)
	if len(s["tools"].([]any)) != 2 || findTool(s, "C") == nil {
		t.Fatal("tool cap")
	}
	if a := findTool(s, "A"); a != nil && a["calls"] != 1 {
		t.Fatal("A recount")
	}
	th2 := New(Options{MaxPending: num(1)})
	th2.Observe(tool("p1", "Bash", 100, "c1"))
	th2.Observe(tool("p2", "Bash", 200, "c2"))
	th2.Observe(result("p3", 300, "c1", true))
	th2.Observe(result("p4", 350, "c2", true))
	row := findTool(th2.Snapshot(0), "Bash")
	eqJSON(t, []any{row["calls"], row["latencySamples"], row["p50Ms"]}, []any{2, 1, 150}, "pending cap")
	th3 := New(Options{MaxMcp: num(1)})
	th3.Observe(tool("s1", "mcp__one__a", 10, "c1"))
	th3.Observe(tool("s2", "mcp__two__b", 20, "c2"))
	th3.Observe(tool("s3", "mcp__two__c", 30, "c3"))
	mcp := th3.Snapshot(0)["mcp"].([]any)
	if len(mcp) != 1 || mcp[0].(map[string]any)["server"] != "two" || mcp[0].(map[string]any)["tools"] != 2 {
		t.Fatal("mcp cap")
	}
}

func TestPrivacy(t *testing.T) {
	th := New(Options{})
	th.Observe(&event.Event{Type: "tool", Key: "p1", SessionID: "s1", CallID: "c1", Ts: 100, Cwd: "/private/project",
		Tool: &event.Tool{Name: "Bash", Summary: "cat /private/secret-file.txt --token=hunter2", Files: []string{"/private/secret-file.txt"}}})
	th.Observe(&event.Event{Type: "tool_result", Key: "p2", SessionID: "s1", CallID: "c1", Ts: 200, OK: event.B(true), Text: "should not copy"})
	b, _ := json.Marshal(th.Snapshot(0))
	for _, secret := range []string{"secret-file", "hunter2", "/private/project", "should not copy"} {
		if strings.Contains(string(b), secret) {
			t.Fatalf("leaked %s", secret)
		}
	}
}
