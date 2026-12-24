package app

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kulis/internal/calendar"
	"kulis/internal/event"
	"kulis/internal/jsx"
)

// Regression tests for bug-hunt round 101 (reviewer C), see .bughunt/ledger.md.

// askJSON asks the running server; it reports a problem without ending the test (OnListening runs inside Start).
func askJSON(t *testing.T, port int, path string) map[string]any {
	t.Helper()
	c := http.Client{Timeout: 30 * time.Second}
	res, err := c.Get(fmt.Sprintf("http://127.0.0.1:%d%s", port, path))
	if err != nil {
		t.Error(err)
		return nil
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil || res.StatusCode != 200 {
		t.Errorf("%s: %d %.200s", path, res.StatusCode, b)
	}
	return m
}

// claudeLine is one line of a synthetic Claude Code transcript with a model call.
func claudeLine(sid, id string, ts float64) string {
	return fmt.Sprintf(`{"type":"assistant","uuid":"%s","sessionId":"%s","cwd":"/w/demo","timestamp":"%s","message":{"id":"msg_%s","role":"assistant","model":"claude-sonnet-4-5","content":[{"type":"text","text":"done"}],"stop_reason":"end_turn","usage":{"input_tokens":1000,"output_tokens":100}}}`+"\n",
		id, sid, time.UnixMilli(int64(ts)).UTC().Format("2006-01-02T15:04:05.000Z"), id)
}

// R101-C1: a dashboard with the Today view open asks before the first scan is through. The feed took the sessions read
// after that for new ones.
func TestTodayDuringTheFirstScanInventsNoStarts(t *testing.T) {
	home := realTemp(t)
	for i := range 3 {
		sid := fmt.Sprintf("1111111%d-0000-4000-8000-000000000000", i)
		putFile(t, filepath.Join(home, ".claude", "projects", "-w-demo", sid+".jsonl"), claudeLine(sid, sid[:8], jsx.NowMs()-5*calendar.DayMs))
	}
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true, OnListening: func(port int) { askJSON(t, port, "/api/today") }})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if n := len(askJSON(t, a.Port(), "/api/snapshot")["sessions"].([]any)); n != 3 {
		t.Fatalf("%d sessions, want 3", n)
	}
	if ev := askJSON(t, a.Port(), "/api/today")["events"].([]any); len(ev) != 0 {
		t.Errorf("sessions that ended five days ago are in today's feed: %v", ev)
	}
}

// R101-C2: the same moment for the limits: with only a part of the usage read, the current window is not known yet, and
// recording it replaced the saved samples of the real one.
func TestLimitsDuringTheFirstScanKeepSavedSamples(t *testing.T) {
	home := realTemp(t)
	now := jsx.NowMs()
	first := now - 90*60_000
	reset := math.Floor(first/3_600_000)*3_600_000 + 5*3_600_000
	sid := "22222222-0000-4000-8000-000000000000"
	putFile(t, filepath.Join(home, ".claude", "projects", "-w-demo", sid+".jsonl"), claudeLine(sid, "a", first)+claudeLine(sid, "b", now-60_000))
	hist, _ := json.Marshal(map[string]any{"v": 1, "savedAt": now - 600_000, "stats": nil,
		"limits": map[string]any{"claude": map[string]any{"tier": "zz-tier", "samples": map[string]any{
			"five_hour": []any{map[string]any{"at": now - 2*calendar.DayMs, "usdPerPct": 0.01, "tier": "zz-tier"}}, "seven_day": []any{}}}},
		"limitSamples": map[string]any{"v": 1, "keys": map[string]any{"claude|five_hour": map[string]any{"p": "Claude", "w": "5-hour", "r": reset,
			"s": []any{[]any{now - 3_000_000, 11}, []any{now - 2_000_000, 22}}}}}})
	putFile(t, filepath.Join(home, ".config", "kulis", "history.json"), string(hist))
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true, History: true, OnListening: func(port int) { askJSON(t, port, "/api/limits") }})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, _ := json.Marshal(askJSON(t, a.Port(), "/api/limits"))
	if !strings.Contains(string(b), ",11],[") || !strings.Contains(string(b), ",22]") {
		t.Errorf("the saved samples of the running window are gone: %s", b)
	}
}

// R101-C4: when a session moves into a hidden project, only its own test runs go, not those of the other sessions of the
// project it came from.
func TestMovedSessionTakesOnlyItsOwnTestRuns(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	run := func(sid string, back float64, ok bool) []event.Event {
		mk := func(ev event.Event, key string, back float64) event.Event {
			ev.Key, ev.Harness, ev.SessionID, ev.Ts, ev.Cwd = sid+key, "claude", sid, now-back, "/w/open"
			return ev
		}
		return []event.Event{mk(event.Event{Type: "session"}, "s", back+1000),
			mk(event.Event{Type: "tool", CallID: "c", Tool: &event.Tool{Name: "Bash", Summary: "npm test " + sid}}, "t", back),
			mk(event.Event{Type: "tool_result", CallID: "c", OK: &ok}, "r", back-500)}
	}
	a.ingestLocked(append(run("stays", 80_000, true), run("moves", 60_000, false)...))
	a.ingestLocked([]event.Event{{Key: "m", Harness: "claude", SessionID: "moves", Ts: now, Type: "message", Role: "user", Text: "x", Cwd: "/w/secretproj"}})
	m := askJSON(t, a.Port(), "/api/tests")
	b, _ := json.Marshal(m)
	if strings.Contains(string(b), "npm test moves") {
		t.Errorf("runs of the hidden session are left: %s", b)
	}
	if !strings.Contains(string(b), "npm test stays") {
		t.Fatalf("runs of the visible session are gone: %s", b)
	}
	p := m["projects"].([]any)[0].(map[string]any)
	if p["pass"] != 1.0 || p["fail"] != 0.0 || p["redSince"] != nil || len(p["timeline"].([]any)) != 1 {
		t.Errorf("not only the visible session's run counts: %s", b)
	}
}
