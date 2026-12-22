package app

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func repoRoot(t *testing.T) string {
	t.Helper()
	r, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(r, "web", "index.html")); err != nil {
		t.Skip("web/ not found next to the Go module")
	}
	return r
}

func getJSON(t *testing.T, port int, path string) map[string]any {
	t.Helper()
	res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d%s", port, path))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 {
		t.Fatalf("%s: status %d: %s", path, res.StatusCode, b)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
	return m
}

func TestDemoServesEveryMainRoute(t *testing.T) {
	seed := 7
	a, err := Start(Options{Home: t.TempDir(), Demo: true, Seed: &seed, RepoRoot: repoRoot(t), NoNetwork: true})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	p := a.Port()
	snap := getJSON(t, p, "/api/snapshot")
	if snap["demo"] != true || snap["ready"] != true {
		t.Fatalf("snapshot demo/ready: %v %v", snap["demo"], snap["ready"])
	}
	if n := len(snap["sessions"].([]any)); n < 10 {
		t.Fatalf("demo sessions = %d", n)
	}
	for _, path := range []string{"/api/health", "/api/stats", "/api/limits", "/api/summary", "/api/pricing", "/api/models",
		"/api/activity", "/api/projects", "/api/budget", "/api/waiting", "/api/tools", "/api/tests", "/api/waste",
		"/api/trends", "/api/today", "/api/runs", "/api/setup", "/api/provider-status"} {
		getJSON(t, p, path)
	}
	if l := getJSON(t, p, "/api/limits"); len(l) == 0 {
		t.Fatal("demo limits are empty")
	}
	h := getJSON(t, p, "/api/health")
	if nw := h["network"].(map[string]any); nw["live"] != false || nw["prices"] != false || nw["status"] != false {
		t.Fatalf("demo network must be off: %v", nw)
	}
}

func writeClaudeSession(t *testing.T, home string) string {
	t.Helper()
	dir := filepath.Join(home, ".claude", "projects", "-work-proj")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id := "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa"
	ts := time.Now().Add(-2 * time.Minute).UTC()
	iso := func(d time.Duration) string { return ts.Add(d).Format("2006-01-02T15:04:05.000Z") }
	lines := []string{
		fmt.Sprintf(`{"type":"user","sessionId":"%s","cwd":"/work/proj","timestamp":"%s","uuid":"u1","message":{"role":"user","content":"fix the parser"}}`, id, iso(0)),
		fmt.Sprintf(`{"type":"assistant","sessionId":"%s","cwd":"/work/proj","timestamp":"%s","uuid":"a1","requestId":"r1","message":{"id":"m1","role":"assistant","model":"claude-sonnet-4-5","content":[{"type":"text","text":"done"}],"stop_reason":"end_turn","usage":{"input_tokens":1000,"output_tokens":200,"cache_read_input_tokens":5000,"cache_creation_input_tokens":0}}}`, id, iso(3*time.Second)),
	}
	if err := os.WriteFile(filepath.Join(dir, id+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestRealHomeSessionCostAndHistory(t *testing.T) {
	home := t.TempDir()
	id := writeClaudeSession(t, home)
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true, History: true})
	if err != nil {
		t.Fatal(err)
	}
	p := a.Port()
	snap := getJSON(t, p, "/api/snapshot")
	var found map[string]any
	for _, s := range snap["sessions"].([]any) {
		if m := s.(map[string]any); m["id"] == id {
			found = m
		}
	}
	if found == nil {
		t.Fatalf("session %s missing from snapshot", id)
	}
	if found["harness"] != "claude" || found["model"] != "claude-sonnet-4-5" {
		t.Fatalf("session view: %v", found)
	}
	if c, ok := found["cost"].(map[string]any)["apiEquivalentUsd"].(float64); !ok || c <= 0 {
		t.Fatalf("cost = %v", found["cost"])
	}
	if l := getJSON(t, p, "/api/limits"); l["providers"] == nil {
		t.Fatalf("limits payload without providers: %v", l)
	}
	sum := getJSON(t, p, "/api/summary")
	if _, ok := sum["limits"].([]any); !ok {
		t.Fatalf("summary.limits = %#v", sum["limits"])
	}
	d := getJSON(t, p, "/api/session?id="+id)
	if d["id"] != id || len(d["usage"].([]any)) != 1 {
		t.Fatalf("session detail: %v", d)
	}
	a.Close()
	b, err := os.ReadFile(filepath.Join(home, ".config", "kulis", "history.json"))
	if err != nil {
		t.Fatal(err)
	}
	var hist map[string]any
	if err := json.Unmarshal(b, &hist); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"stats", "limits", "alerts"} { // limitSamples is left out until a window has samples, as in Node
		if hist[k] == nil {
			t.Fatalf("history.json has no %q", k)
		}
	}
}

func TestSSEHelloCarriesSnapshot(t *testing.T) {
	seed := 3
	a, err := Start(Options{Home: t.TempDir(), Demo: true, Seed: &seed, RepoRoot: repoRoot(t), NoNetwork: true})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/api/events", a.Port()))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	sc := bufio.NewScanner(res.Body)
	sc.Buffer(make([]byte, 1<<20), 64<<20)
	deadline := time.Now().Add(5 * time.Second)
	for sc.Scan() && time.Now().Before(deadline) {
		line, ok := strings.CutPrefix(sc.Text(), "data: ")
		if !ok {
			continue
		}
		var f map[string]any
		if json.Unmarshal([]byte(line), &f) == nil && f["type"] == "hello" {
			data, _ := f["data"].(map[string]any)
			if snap, _ := data["snapshot"].(map[string]any); snap == nil || snap["sessions"] == nil {
				t.Fatalf("hello without a snapshot: %.300v", f)
			}
			return
		}
	}
	t.Fatal("no hello event")
}

// The window closing and a signal can both call Close: the second caller must not return (and end the process) while
// the first is still saving the history.
func TestSecondCloseWaitsForTheFirst(t *testing.T) {
	a, err := Start(Options{Home: t.TempDir(), RepoRoot: repoRoot(t), NoNetwork: true, History: true})
	if err != nil {
		t.Fatal(err)
	}
	a.timersDone.Add(1) // holds the first Close before its save
	first, second := make(chan struct{}), make(chan struct{})
	go func() { a.Close(); close(first) }()
	for !a.isClosed() {
		time.Sleep(time.Millisecond)
	}
	go func() { a.Close(); close(second) }()
	select {
	case <-second:
		t.Error("the second Close returned before the shutdown finished")
	case <-time.After(100 * time.Millisecond):
	}
	a.timersDone.Done()
	<-first
	<-second
}
