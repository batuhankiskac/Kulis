package testhealth

import (
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"

	"kulis/internal/event"
)

const T0 = 1_000_000.0
const hour2 = 2 * 60 * 60 * 1000.0

func toolEv(key string, ts float64, callID, summary string) *event.Event {
	return &event.Event{Type: "tool", Key: key, Harness: "claude", SessionID: "s1", Ts: ts, CallID: callID, Tool: &event.Tool{Name: "Bash", Summary: summary}}
}

func resultEv(key string, ts float64, callID string, ok *bool) *event.Event {
	return &event.Event{Type: "tool_result", Key: key, Harness: "claude", SessionID: "s1", Ts: ts, CallID: callID, OK: ok}
}

func errorEv(key string, ts float64, callID string) *event.Event {
	return &event.Event{Type: "tool_error", Key: key, Harness: "claude", SessionID: "s1", Ts: ts, CallID: callID}
}

func sid(ev *event.Event, s string) *event.Event { ev.SessionID = s; return ev }

var yes, no = event.B(true), event.B(false)

func meta(p string) Meta     { return Meta{Project: p, Harness: "claude"} }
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

func proj(s map[string]any, i int) map[string]any { return s["projects"].([]any)[i].(map[string]any) }
func totals(s map[string]any) map[string]any      { return s["totals"].(map[string]any) }

func TestRedFollowsStartOrder(t *testing.T) {
	h := New(Options{Now: func() float64 { return T0 + 10_000 }})
	p := meta("p")
	h.Observe(sid(toolEv("a1", T0+1000, "c1", "npm test"), "s1"), p)
	h.Observe(sid(toolEv("a2", T0+3000, "c2", "npm test"), "s2"), p)
	h.Observe(sid(resultEv("ra1", T0+3600, "c1", no), "s1"), p)
	h.Observe(sid(resultEv("ra2", T0+3500, "c2", yes), "s2"), p)
	first := proj(h.Snapshot(T0+5000), 0)
	eqJSON(t, []any{first["lastTest"].(map[string]any)["ok"], first["redSince"], first["redMs"]}, []any{true, nil, 2000}, "first")

	h2 := New(Options{Now: func() float64 { return T0 + 10_000 }})
	h2.Observe(sid(toolEv("b1", T0+1000, "c1", "npm test"), "s1"), p)
	h2.Observe(sid(toolEv("b2", T0+5000, "c2", "npm test"), "s2"), p)
	h2.Observe(sid(resultEv("rb2", T0+5100, "c2", no), "s2"), p)
	h2.Observe(sid(resultEv("rb1", T0+5200, "c1", yes), "s1"), p)
	second := proj(h2.Snapshot(T0+7000), 0)
	eqJSON(t, []any{second["lastTest"].(map[string]any)["ok"], second["redSince"], second["redMs"]}, []any{false, T0 + 5000, 2000}, "second")
	eqJSON(t, proj(h2.Snapshot(T0+8000), 0)["redMs"], 3000, "open red grows")
}

func TestClassify(t *testing.T) {
	cases := []struct{ name, summary, kind string }{
		{"Bash", "npm test", "test"}, {"Bash", "npm run test -- --watch", "test"}, {"Bash", "pnpm test", "test"},
		{"Bash", "yarn test:unit", "test"}, {"Bash", "bun test", "test"}, {"Bash", "npx vitest run", "test"},
		{"Bash", "jest --coverage", "test"}, {"Bash", "pytest -q", "test"}, {"Bash", "python3 -m pytest tests", "test"},
		{"Bash", "cargo test -- --nocapture", "test"}, {"Bash", "cargo build --release", "build"}, {"Bash", "go test ./...", "test"},
		{"Bash", "go build ./cmd/app", "build"}, {"Bash", "make test", "test"}, {"Bash", "make -j4 build", "build"},
		{"Bash", "npm run build", "build"}, {"Bash", "pnpm run build", "build"}, {"Bash", "tsc --noEmit", "build"},
		{"Bash", "swift test", "test"}, {"Bash", "swift build", "build"}, {"Bash", "dotnet test", "test"},
		{"Bash", "dotnet build", "build"}, {"Bash", "xcodebuild test -scheme App", "test"}, {"Bash", "xcodebuild -scheme App build", "build"},
		{"Bash", "docker build -t app .", "build"}, {"Bash", "cd api && npm test", "test"}, {"Bash", "FOO=1 timeout 60 pytest", "test"},
		{"Bash", `bash -lc "npm test"`, "test"}, {"Bash", "npx pytest", "test"}, {"Bash", "node --test", "test"},
		{"Bash", "./gradlew test", "test"}, {"Bash", "mvn package", "build"}, {"pytest", "", "test"}, {"npm test", "", "test"},
	}
	for _, c := range cases {
		r := ClassifyTestTool(&event.Tool{Name: c.name, Summary: c.summary})
		if r == nil || r.Kind != c.kind || len(r.Command) > 120 {
			t.Fatalf("%s/%s: %+v", c.name, c.summary, r)
		}
	}
	negatives := []*event.Tool{
		{Name: "Bash", Summary: "npm install"}, {Name: "Bash", Summary: "npm run lint"}, {Name: "Bash", Summary: "ls -la"},
		{Name: "Bash", Summary: `echo "npm test"`}, {Name: "Bash", Summary: `git commit -m "fix pytest"`},
		{Name: "Bash", Summary: "python -m pip install x"}, {Name: "Bash", Summary: "cargo run"}, {Name: "Bash", Summary: "go run ."},
		{Name: "Bash", Summary: "docker ps"}, {Name: "Bash", Summary: "xcodebuild -version"}, {Name: "Bash", Summary: "npm start"},
		{Name: "Read", Summary: "src/test/file.js"}, {Name: "Bash", Summary: ""}, nil,
	}
	for _, n := range negatives {
		if r := ClassifyTestTool(n); r != nil {
			t.Fatalf("unexpected match %+v -> %+v", n, r)
		}
	}
	long := ClassifyTestTool(&event.Tool{Name: "Bash", Summary: "npm test " + strings.Repeat("x", 300)})
	if long.Kind != "test" || len(long.Command) != 120 || !strings.HasPrefix(long.Command, "npm test") {
		t.Fatal("long")
	}
}

func TestProjectSnapshot(t *testing.T) {
	h := New(Options{Now: func() float64 { return T0 + 5000 }})
	h.Observe(toolEv("a1", T0+1000, "c1", "npm test"), meta("proj-a"))
	h.Observe(resultEv("a2", T0+1500, "c1", yes), meta("proj-a"))
	h.Observe(toolEv("b1", T0+2000, "c2", "npm run build"), meta("proj-a"))
	h.Observe(resultEv("b2", T0+4000, "c2", no), meta("proj-a"))
	s := h.Snapshot(T0 + 5000)
	eqJSON(t, s["generatedAt"], T0+5000, "generatedAt")
	eqJSON(t, proj(s, 0), map[string]any{
		"project":   "proj-a",
		"lastTest":  map[string]any{"ts": T0 + 1000, "kind": "test", "command": "npm test", "ok": true, "durationMs": 500, "harness": "claude"},
		"lastBuild": map[string]any{"ts": T0 + 2000, "kind": "build", "command": "npm run build", "ok": false, "durationMs": 2000, "harness": "claude"},
		"pass":      1, "fail": 1, "unknown": 0, "redSince": T0 + 2000, "redMs": 3000,
		"timeline": []any{
			map[string]any{"ts": T0 + 1000, "kind": "test", "ok": true, "command": "npm test", "durationMs": 500},
			map[string]any{"ts": T0 + 2000, "kind": "build", "ok": false, "command": "npm run build", "durationMs": 2000},
		},
	}, "project")
	eqJSON(t, totals(s), map[string]any{"runs": 2, "pass": 1, "fail": 1, "projects": 1}, "totals")
}

func TestDedupeAndMatching(t *testing.T) {
	h := New(Options{})
	h.Observe(toolEv("k1", T0, "c1", "npm test"), meta("a"))
	h.Observe(toolEv("k1", T0, "c1", "npm test"), meta("a"))
	h.Observe(resultEv("k2", T0+100, "c1", yes), meta("a"))
	h.Observe(resultEv("k2", T0+100, "c1", yes), meta("a"))
	h.Observe(resultEv("k3", T0+200, "missing", yes), meta("a"))
	h.Observe(toolEv("k4", T0+300, "c4", "npm run lint"), meta("a"))
	h.Observe(resultEv("k5", T0+400, "c4", yes), meta("a"))
	h.Observe(toolEv("k6", T0+500, "", "npm test"), meta("a"))
	s := h.Snapshot(T0 + 1000)
	if len(s["projects"].([]any)) != 1 || proj(s, 0)["pass"] != 1 || len(proj(s, 0)["timeline"].([]any)) != 1 || totals(s)["runs"] != 1 {
		t.Fatalf("%v", s)
	}
}

func TestRedBounds(t *testing.T) {
	h := New(Options{})
	run := func(id string, start, end float64, ok *bool) {
		h.Observe(toolEv(id+"t", start, id, "npm test"), meta("p"))
		h.Observe(resultEv(id+"r", end, id, ok), meta("p"))
	}
	run("r1", T0, T0+100, no)
	run("r2", T0+500, T0+600, no)
	p := proj(h.Snapshot(T0+800), 0)
	eqJSON(t, []any{p["redSince"], p["redMs"]}, []any{T0, 800}, "repeat fail")
	p = proj(h.Snapshot(T0-100), 0)
	eqJSON(t, []any{p["redSince"], p["redMs"]}, []any{T0, 0}, "before since")
	run("r3", T0+2000, T0+2100, yes)
	p = proj(h.Snapshot(T0+5000), 0)
	eqJSON(t, []any{p["redSince"], p["redMs"]}, []any{nil, 2000}, "resolved")
	run("r4", T0+6000, T0+6100, no)
	p = proj(h.Snapshot(T0+6500), 0)
	eqJSON(t, []any{p["redSince"], p["redMs"]}, []any{T0 + 6000, 2500}, "new red")
	p = proj(h.Snapshot(T0+9000), 0)
	eqJSON(t, []any{p["redMs"], p["pass"], p["fail"]}, []any{5000, 1, 3}, "later")
}

func TestPendingExpiry(t *testing.T) {
	h := New(Options{})
	h.Observe(toolEv("e1", T0, "c1", "npm test"), meta("p"))
	h.Snapshot(T0 + hour2 + 1)
	h.Observe(resultEv("e2", T0+hour2+2, "c1", yes), meta("p"))
	s := h.Snapshot(T0 + 3*60*60*1000)
	if len(s["projects"].([]any)) != 0 || totals(s)["runs"] != 0 {
		t.Fatal("expired run recorded")
	}
	h.Observe(toolEv("f1", T0, "c2", "npm test"), meta("p"))
	h.Observe(resultEv("f2", T0+hour2+1, "c2", yes), meta("p"))
	if totals(h.Snapshot(T0 + 3*60*60*1000))["runs"] != 0 {
		t.Fatal("late result")
	}
	h.Observe(toolEv("g1", T0, "c3", "npm test"), meta("p"))
	h.Observe(resultEv("g2", T0+hour2, "c3", yes), meta("p"))
	if totals(h.Snapshot(T0 + 3*60*60*1000))["runs"] != 1 {
		t.Fatal("boundary")
	}
}

func TestToolErrorNoDoubleCount(t *testing.T) {
	h := New(Options{})
	h.Observe(toolEv("a1", T0, "c1", "npm test"), meta("p"))
	h.Observe(errorEv("a2", T0+100, "c1"), meta("p"))
	s := h.Snapshot(T0 + 200)
	if totals(s)["runs"] != 0 || len(s["projects"].([]any)) != 0 {
		t.Fatal("pending counted")
	}
	h.Observe(resultEv("a3", T0+300, "c1", no), meta("p"))
	s = h.Snapshot(T0 + 400)
	p := proj(s, 0)
	eqJSON(t, []any{totals(s)["runs"], p["fail"], p["pass"], len(p["timeline"].([]any))}, []any{1, 1, 0, 1}, "one failed")
	h.Observe(toolEv("b1", T0+1000, "c2", "npm test"), meta("p"))
	h.Observe(resultEv("b2", T0+1100, "c2", yes), meta("p"))
	h.Observe(errorEv("b3", T0+1200, "c2"), meta("p"))
	s = h.Snapshot(T0 + 1300)
	eqJSON(t, []any{totals(s)["runs"], proj(s, 0)["pass"], proj(s, 0)["fail"]}, []any{2, 1, 1}, "error after result")
	h.Observe(toolEv("c1", T0+2000, "c3", "npm test"), meta("p"))
	h.Observe(errorEv("c2", T0+2100, "c3"), meta("p"))
	h.Observe(resultEv("c3", T0+2200, "c3", yes), meta("p"))
	s = h.Snapshot(T0 + 2300)
	eqJSON(t, []any{totals(s)["runs"], proj(s, 0)["fail"], proj(s, 0)["pass"]}, []any{3, 2, 1}, "error before pass")
}

func TestSortUnknownMalformed(t *testing.T) {
	h := New(Options{Now: func() float64 { return T0 + 10000 }})
	add := func(project string, start, end float64) {
		id := project + "-" + string(rune('a'+int(start-T0)/100))
		h.Observe(toolEv(id+"-t", start, id, "npm test"), meta(project))
		h.Observe(resultEv(id+"-r", end, id, yes), meta(project))
	}
	add("beta", T0+100, T0+150)
	add("gamma", T0+500, T0+550)
	add("alpha", T0+500, T0+600)
	s := h.Snapshot(T0 + 1000)
	eqJSON(t, []any{proj(s, 0)["project"], proj(s, 1)["project"], proj(s, 2)["project"]}, []any{"alpha", "gamma", "beta"}, "order")
	h.Observe(toolEv("u1", T0+700, "uc", "npm test"), meta("unknown-proj"))
	h.Observe(resultEv("u2", T0+750, "uc", nil), meta("unknown-proj"))
	s = h.Snapshot(T0 + 800)
	var up map[string]any
	for _, p := range s["projects"].([]any) {
		if p.(map[string]any)["project"] == "unknown-proj" {
			up = p.(map[string]any)
		}
	}
	eqJSON(t, []any{up["unknown"], up["pass"], up["fail"], len(up["timeline"].([]any))}, []any{1, 0, 0, 0}, "unknown")
	for _, ev := range []*event.Event{nil, {}, {Type: "usage", Key: "z1"}, {Type: "tool", Key: "z2"}, {Type: "tool_result", Key: "z3"}, {Type: "tool_error", Key: "z4"}} {
		h.Observe(ev, Meta{})
	}
	h.Observe(toolEv("m1", T0+900, "mc", "npm test"), Meta{})
	h.Observe(resultEv("m2", T0+950, "mc", yes), Meta{})
	if totals(h.Snapshot(T0 + 1000))["runs"] != 4 {
		t.Fatal("no-project run entered history")
	}
	eqJSON(t, h.Snapshot(math.NaN())["generatedAt"], T0+10000, "nan at")
}

func TestCaps(t *testing.T) {
	h := New(Options{MaxProjects: num(2), MaxRunsPerProject: num(3), MaxPending: num(1)})
	addProject := func(name string, start float64) {
		h.Observe(toolEv(name+"-t", start, name+"-c", "npm test"), meta(name))
		h.Observe(resultEv(name+"-r", start+100, name+"-c", yes), meta(name))
	}
	addProject("p1", T0+100)
	addProject("p2", T0+200)
	addProject("p3", T0+300)
	s := h.Snapshot(T0 + 1000)
	eqJSON(t, []any{proj(s, 0)["project"], proj(s, 1)["project"], len(s["projects"].([]any))}, []any{"p3", "p2", 2}, "project cap")

	h2 := New(Options{MaxRunsPerProject: num(3)})
	for i := 0; i < 5; i++ {
		ts := T0 + float64(i)*1000
		c := "c" + string(rune('0'+i))
		ok := event.B(i%2 == 0)
		h2.Observe(toolEv("t"+c, ts, c, "npm test"), meta("p"))
		h2.Observe(resultEv("r"+c, ts+100, c, ok), meta("p"))
	}
	p := proj(h2.Snapshot(T0+6000), 0)
	var tss []any
	for _, r := range p["timeline"].([]any) {
		tss = append(tss, r.(map[string]any)["ts"])
	}
	eqJSON(t, []any{p["pass"].(int) + p["fail"].(int), tss}, []any{5, []any{T0 + 2000, T0 + 3000, T0 + 4000}}, "timeline cap")

	h3 := New(Options{MaxPending: num(1)})
	h3.Observe(toolEv("p1", T0, "c1", "npm test"), meta("p"))
	h3.Observe(toolEv("p2", T0+10, "c2", "npm test"), meta("p"))
	h3.Observe(resultEv("p3", T0+20, "c1", yes), meta("p"))
	h3.Observe(resultEv("p4", T0+30, "c2", yes), meta("p"))
	if totals(h3.Snapshot(T0 + 100))["runs"] != 1 {
		t.Fatal("pending cap")
	}

	h4 := New(Options{})
	project, harness := strings.Repeat("P", 300), strings.Repeat("H", 300)
	te := toolEv("l1", T0, "c", "npm test "+strings.Repeat("x", 300))
	te.Harness = harness
	h4.Observe(te, Meta{project, harness})
	re := resultEv("l2", T0+50, "c", yes)
	re.Harness = harness
	h4.Observe(re, Meta{project, harness})
	row := proj(h4.Snapshot(T0+100), 0)
	lt := row["lastTest"].(map[string]any)
	if len(row["project"].(string)) != 120 || len(lt["command"].(string)) != 120 || len(lt["harness"].(string)) != 60 {
		t.Fatal("clip")
	}
}

func TestPrivacyAndForget(t *testing.T) {
	h := New(Options{})
	h.Observe(&event.Event{Type: "tool", Key: "p1", Harness: "claude", SessionID: "s1", Ts: T0, CallID: "c1", Cwd: "/private/project",
		Tool: &event.Tool{Name: "Bash", Summary: "npm test", Files: []string{"/private/secret-file.js"}}}, Meta{"proj-a", "claude"})
	h.Observe(&event.Event{Type: "tool_result", Key: "p2", Harness: "claude", SessionID: "s1", Ts: T0 + 100, CallID: "c1", OK: yes,
		Text: "raw-output-should-not-copy"}, Meta{"proj-a", "claude"})
	s := h.Snapshot(T0 + 200)
	b, _ := json.Marshal(s)
	for _, secret := range []string{"/private/project", "secret-file", "raw-output-should-not-copy"} {
		if strings.Contains(string(b), secret) {
			t.Fatalf("leaked %s", secret)
		}
	}
	if len(proj(s, 0)) != 9 || len(s) != 3 {
		t.Fatal("keys")
	}
	h.Observe(toolEv("q1", T0+300, "c9", "npm test"), meta("proj-a"))
	h.ForgetProject("proj-a")
	h.Observe(resultEv("q2", T0+400, "c9", yes), Meta{})
	if len(h.Snapshot(T0 + 500)["projects"].([]any)) != 0 {
		t.Fatal("forget")
	}
}
