package demo

import (
	"encoding/json"
	"math"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

var nowFixed = float64(time.Date(2025, 6, 15, 12, 0, 0, 0, time.UTC).UnixMilli())

const dMs = 24 * 3600_000.0

func mk(seed int) *Demo {
	return New(Options{Seed: seed, Now: func() float64 { return nowFixed }, Location: time.UTC})
}

func js(v any) string { b, _ := json.Marshal(v); return string(b) }

func histJSON(d *Demo) string {
	var parts []string
	for _, e := range d.History() {
		parts = append(parts, js(jsShape(e, true)))
	}
	return "[" + strings.Join(parts, ",") + "]"
}

func TestDeterministic(t *testing.T) {
	a, b := histJSON(mk(42)), histJSON(mk(42))
	if a != b || len(a) < 100 {
		t.Fatal("same seed differs")
	}
	if histJSON(mk(7)) == a || histJSON(mk(7)) != histJSON(mk(7)) {
		t.Fatal("seed 7")
	}
	d := mk(42)
	if histJSON(d) != histJSON(d) {
		t.Fatal("repeat calls")
	}
}

func TestCoverageAndPaths(t *testing.T) {
	s := histJSON(mk(42))
	for _, h := range []string{"claude", "omp", "nvidia-nim", "codex", "vibe", "llama"} {
		if !strings.Contains(s, h) {
			t.Fatal("missing", h)
		}
	}
	if strings.Contains(s, "/Use"+"rs/") || regexp.MustCompile(`(?i)<html|<!doctype|<body`).MatchString(s) {
		t.Fatal("real-looking path or raw HTML")
	}
}

func TestSidechainsAndSpan(t *testing.T) {
	h := mk(42).History()
	kids := map[string]map[string]bool{}
	minTs, maxTs := math.Inf(1), math.Inf(-1)
	for _, e := range h {
		if e.ParentSessionID != "" {
			if kids[e.ParentSessionID] == nil {
				kids[e.ParentSessionID] = map[string]bool{}
			}
			kids[e.ParentSessionID][e.SessionID] = true
		}
		minTs, maxTs = math.Min(minTs, e.Ts), math.Max(maxTs, e.Ts)
	}
	biggest := 0
	for _, k := range kids {
		biggest = max(biggest, len(k))
	}
	if biggest < 3 || biggest > 6 {
		t.Fatal("children", biggest)
	}
	if maxTs-minTs < 25*dMs || minTs < nowFixed-40*dMs || maxTs > nowFixed-6*60000 {
		t.Fatal("span", (maxTs-minTs)/dMs)
	}
}

func TestStartStopTicks(t *testing.T) {
	var mu sync.Mutex
	var batches [][]event.Event
	d := New(Options{Seed: 3, Emit: func(e []event.Event) { mu.Lock(); batches = append(batches, e); mu.Unlock() }, IntervalMs: 10})
	d.Start()
	time.Sleep(150 * time.Millisecond)
	d.Stop()
	time.Sleep(30 * time.Millisecond)
	mu.Lock()
	n := len(batches)
	mu.Unlock()
	if n < 2 {
		t.Fatal("emitted", n)
	}
	time.Sleep(60 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if len(batches) != n {
		t.Fatal("emits after stop")
	}
	d.Stop()
	d.Start() // resumes the timer only: no second opening scene
	d.Stop()
}

func TestLiveCapAndTaskCue(t *testing.T) {
	T := float64(time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC).UnixMilli())
	var evs []event.Event
	d := New(Options{Seed: 7, Now: func() float64 { return T }, Emit: func(e []event.Event) { evs = append(evs, e...) }})
	d.Start()
	d.Stop()
	for i := 0; i < 6*50; i++ {
		T += 1200
		d.Step()
		if d.LiveCount() > LiveCap {
			t.Fatal("live cap", d.LiveCount())
		}
	}
	subs := 0
	for _, s := range evs {
		if s.Type != "session" || s.ParentSessionID == "" {
			continue
		}
		subs++
		found := false
		for _, e := range evs {
			if e.Type == "tool" && e.SessionID == s.ParentSessionID && e.Tool.Name == "Task" && e.Ts <= s.Ts && s.Ts-e.Ts < 5000 {
				found = len(e.Tool.Summary) <= 60
				break
			}
		}
		if !found {
			t.Fatal("no Task call before", s.SessionID)
		}
	}
	if subs < 3 {
		t.Fatal("subagents", subs)
	}
	exited := map[string]bool{}
	for _, e := range evs {
		if e.Type == "exit" {
			exited[e.SessionID] = true
		}
	}
	ended := 0
	for _, e := range evs {
		if e.Type == "end" && e.ParentSessionID != "" {
			ended++
			if !exited[e.SessionID] {
				t.Fatal("subagent did not exit", e.SessionID)
			}
		}
	}
	if ended == 0 {
		t.Fatal("no subagent ended")
	}
}

func TestPlanScenes(t *testing.T) {
	var evs []event.Event
	d := New(Options{Seed: 42, Now: func() float64 { return nowFixed }, Emit: func(e []event.Event) { evs = append(evs, e...) }})
	d.Start()
	d.Stop()
	sources := map[string]bool{}
	sessions := map[string]bool{}
	for _, e := range evs {
		if e.Plan != nil {
			sources[e.Plan.Source] = true
			sessions[e.SessionID] = true
		}
	}
	if len(sessions) < 3 || !sources["workflow"] || !sources["tasks"] || !sources["agents"] {
		t.Fatal(sources, sessions)
	}
}

func TestLimitsAndExtras(t *testing.T) {
	d := mk(42)
	lim := d.Limits(nowFixed)
	if !reflect.DeepEqual(roundTrip(lim), roundTrip(mk(42).Limits(nowFixed))) {
		t.Fatal("limits not deterministic")
	}
	sources := map[string]bool{}
	for _, p := range lim["providers"].([]any) {
		for _, w := range p.(map[string]any)["windows"].([]any) {
			wm := w.(map[string]any)
			sources[wm["source"].(string)] = true
			if _, ok := wm["planning"].(map[string]any)["remainingPct"]; !ok {
				t.Fatal("planning")
			}
			if u := wm["usedPct"].(float64); u < 0 || u > 100 {
				t.Fatal(u)
			}
			if wm["source"] == "estimated" && wm["estimated"] != true {
				t.Fatal("estimated flag")
			}
		}
	}
	for _, s := range []string{"live", "cached", "estimated"} {
		if !sources[s] {
			t.Fatal("source", s)
		}
	}
	st := d.ProviderStatus(nowFixed)
	if len(st["anthropic"].(map[string]any)["incidents"].([]any)) < 1 {
		t.Fatal("incident")
	}
	p := d.OpenrouterPrices()
	if len(p) != 1 || p["cirrus-2-large"].In != 0.9 {
		t.Fatal(p)
	}
	a := d.ProjectOf("/work/fictional-app")
	if a.Root != "" || a.Key == "" || a.Name != "fictional-app" || *d.ProjectOf("/work/fictional-app") != *a || d.ProjectOf("/work/other-app").Key == a.Key {
		t.Fatal(a)
	}
	if lines := strings.Split(d.Reflog("/home/demo/acme-api"), "\n"); len(lines) != 3 || !strings.Contains(lines[0], "Demo Builder <demo@example.test>") {
		t.Fatal(lines)
	}
}

func TestPerfFields(t *testing.T) {
	h := mk(42).History()
	measured, estimated, ttft := 0, 0, 0
	statuses := map[int]bool{}
	html530 := false
	for _, e := range h {
		if e.Type != "usage" {
			continue
		}
		switch e.SpeedBasis {
		case "measured":
			measured++
			if *e.DurationMs <= 0 {
				t.Fatal("duration")
			}
			if e.TtftMs != nil {
				ttft++
				if *e.TtftMs < 0 || *e.TtftMs >= *e.DurationMs {
					t.Fatal("ttft")
				}
			}
		case "estimated":
			estimated++
			if e.TtftMs != nil || e.Tokens.Out < 20 || *e.DurationMs <= 300 || *e.DurationMs > 600_000 || (e.Harness != "claude" && e.Harness != "codex") {
				t.Fatal("estimated row", js(jsShape(e, true)))
			}
		}
		if e.ErrorStatus != nil {
			statuses[*e.ErrorStatus] = true
			if e.StopReason != "error" || len(e.ErrorText) > 120 || strings.Contains(e.ErrorText, "<") {
				t.Fatal("error row")
			}
			if *e.ErrorStatus == 530 && e.ErrorText == "HTML error page (status 530)" {
				html530 = true
			}
		}
	}
	if measured < 20 || ttft < 10 || estimated < 10 || !statuses[429] || !statuses[530] || !statuses[503] {
		t.Fatal(measured, ttft, estimated, statuses)
	}
	if !html530 && sanitizeReal() {
		t.Fatal("sanitised HTML 530 missing")
	}
}

func TestRngAndHash(t *testing.T) {
	// mulberry32(42): first outputs from the original JS implementation.
	r := makeRng(42)
	want := []float64{0.6011037519201636, 0.44829055899754167, 0.8524657934904099}
	for i, w := range want {
		if g := r.f(); g != w {
			t.Fatalf("f() #%d = %v want %v", i, g, w)
		}
	}
	if makeRng(-1).a != 0xffffffff {
		t.Fatal("seed >>> 0")
	}
	if jsx.Round(-2.5) != -2 || jsx.Round(2.5) != 3 {
		t.Fatal("jsRound")
	}
}
