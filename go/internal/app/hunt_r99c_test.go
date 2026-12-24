package app

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

// startHome starts the app with every built-in adapter over an invented home folder.
func startHome(t *testing.T, setup func(home string)) *App {
	t.Helper()
	t.Setenv("KULIS_LIVE_LIMITS", "0")
	for _, k := range []string{"CLINE_DIR", "CLINE_DATA_DIR", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"} {
		t.Setenv(k, "")
	}
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	setup(home)
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true, History: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.Close)
	return a
}

func writeFileAt(t *testing.T, p, body string, at time.Time) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(p, at, at); err != nil {
		t.Fatal(err)
	}
}

// R99-C3: the folder and the model of a session can be in another, older file than its usage. The usage must still be
// priced and booked under its project.
func TestUsageReadBeforeItsModelAndFolder(t *testing.T) {
	now := time.Now().Add(-time.Hour)
	ts := now.UTC().Format(time.RFC3339)
	a := startHome(t, func(home string) {
		dir := filepath.Join(home, ".cline", "data", "sessions", "task1")
		cwd, _ := json.Marshal(filepath.Join(home, "acme-api"))
		writeFileAt(t, filepath.Join(dir, "task1.json"), `{"session_id":"task1","started_at":"`+ts+`","cwd":`+string(cwd)+`,"model":"claude-sonnet-4-5","provider":"anthropic"}`, now)
		writeFileAt(t, filepath.Join(dir, "task1.messages.json"),
			`{"messages":[{"role":"assistant","id":"m1","ts":"`+ts+`","metrics":{"inputTokens":1000,"outputTokens":500},"content":[{"type":"tool_use","id":"b1","name":"Bash"}]}]}`, now.Add(5*time.Second))
	})
	list := getJSON(t, a.Port(), "/api/snapshot")["sessions"].([]any)
	if len(list) != 1 {
		t.Fatalf("sessions = %d", len(list))
	}
	if c := list[0].(map[string]any)["cost"].(map[string]any); c["basis"] != "notional" || c["apiEquivalentUsd"].(float64) <= 0 {
		t.Errorf("cost = %v", c)
	}
	rows := getJSON(t, a.Port(), "/api/waste")["rows"].(map[string]any)["byProject"].([]any)
	if len(rows) != 1 || rows[0].(map[string]any)["name"] != "acme-api" {
		t.Errorf("waste rows by project = %v", rows)
	}
}

// R99-C4: a scan after the first one can also read a child before the parent that hides it. The child must not reach
// the clients in between.
func TestLaterScanHoldsSessionsNotYetMatched(t *testing.T) {
	var home string
	a := startHome(t, func(h string) {
		home = h
		writeFileAt(t, filepath.Join(h, ".config", "kulis", "hidden.json"), `{"projects":["secretproj"]}`, time.Now())
		if err := os.MkdirAll(filepath.Join(h, ".pi", "agent", "sessions"), 0o755); err != nil {
			t.Fatal(err)
		}
	})
	var mu sync.Mutex
	var frames []string
	off := a.bus.Subscribe(func(_ string, data any) {
		b, _ := json.Marshal(data)
		mu.Lock()
		frames = append(frames, string(b))
		mu.Unlock()
	})
	defer off()
	const parent, child, visible = "aaaaaaaa-0000-4000-8000-000000000001", "aaaaaaaa-0000-4000-8000-000000000002", "aaaaaaaa-0000-4000-8000-000000000003"
	now := time.Now()
	ts := now.UTC().Format(time.RFC3339)
	stage := filepath.Join(home, "stage")
	put := func(id, cwd, extra string, at time.Time) {
		c, _ := json.Marshal(filepath.Join(home, cwd))
		writeFileAt(t, filepath.Join(stage, "2026-01-01T00-00-00-000Z_"+id+".jsonl"), `{"type":"session","version":3,"id":"`+id+`","timestamp":"`+ts+`","cwd":`+string(c)+extra+`}
{"type":"message","id":"u1","timestamp":"`+ts+`","message":{"role":"user","content":"zz`+cwd+`"}}
`, at)
	}
	put(parent, "secretproj", "", now.Add(-10*time.Second))
	put(child, "lib", `,"parentSession":"x_`+parent+`.jsonl"`, now)
	put(visible, "other", `,"parentSession":"x_aaaaaaaa-0000-4000-8000-000000000009.jsonl"`, now)
	// Both files appear at once, so one scan reads them, the newest first.
	if err := os.Rename(stage, filepath.Join(home, ".pi", "agent", "sessions", "demo")); err != nil {
		t.Fatal(err)
	}
	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		a.mu.Lock()
		ok := a.store.Get(visible) != nil && a.x.hiddenSess[child]
		a.mu.Unlock()
		if ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the new sessions were not read")
		}
	}
	mu.Lock()
	defer mu.Unlock()
	for _, f := range frames {
		if strings.Contains(f, "zzlib") {
			t.Fatalf("the child of a hidden session was sent to the clients: %.300s", f)
		}
	}
}

// R99-C5: the models without a price are listed with their tokens; those of a session found to be hidden must go.
func TestHiddenSessionLeavesNoUnpricedModel(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	use := func(id, model string) event.Event {
		return event.Event{Key: id + ":u", Harness: "claude", SessionID: id, Ts: now - 1000, Type: "usage", Model: model, Tokens: &event.Tokens{In: 100, Out: 5}}
	}
	a.ingestLocked([]event.Event{use("hid-c1", "zzmarker-model"), use("vis-c1", "other-model")})
	a.ingestLocked([]event.Event{{Key: "s", Harness: "claude", SessionID: "hid-c1", Ts: now, Type: "session", Cwd: "/w/secretproj"}})
	assertNoTrace(t, a, "zzmarker")
	rows := getJSON(t, a.Port(), "/api/pricing")["unpriced"].([]any)
	if len(rows) != 1 || rows[0].(map[string]any)["model"] != "other-model" {
		t.Errorf("unpriced = %v", rows)
	}
}
