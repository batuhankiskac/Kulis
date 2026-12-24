package app

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"kulis/internal/adapters"
	"kulis/internal/event"
	"kulis/internal/hidden"
	"kulis/internal/jsx"
	"kulis/internal/project"
)

func startHidden(t *testing.T, cfg string) *App {
	t.Helper()
	home := t.TempDir()
	dir := filepath.Join(home, ".config", "kulis")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "hidden.json"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	a, err := Start(Options{Home: home, RepoRoot: repoRoot(t), NoNetwork: true, History: true, Adapters: []adapters.Adapter{}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.Close)
	return a
}

// useResolver replaces the project resolver, for the gate of the hidden projects too.
func useResolver(a *App, r *project.Resolver) {
	a.x.resolver = r
	a.hide = a.newGate(hidden.LoadConfig(hidden.LoadOptions{Home: a.o.Home}))
	a.perSession = a.sessionParts()
}

var hiddenRoutes = []string{"/api/snapshot", "/api/stats", "/api/health", "/api/summary", "/api/limits", "/api/models", "/api/activity",
	"/api/projects?range=all", "/api/budget", "/api/waiting", "/api/tools", "/api/tests", "/api/waste", "/api/trends", "/api/today",
	"/api/runs", "/api/commits", "/api/archive", "/api/replay", "/api/search?q=zzmarker", "/api/session?id=hid-c1", "/api/pricing"}

// assertNoTrace fails when any answer or the written history names one of the marks.
func assertNoTrace(t *testing.T, a *App, marks ...string) {
	t.Helper()
	check := func(where, body string) {
		for _, m := range marks {
			if i := strings.Index(body, m); i >= 0 {
				t.Errorf("%s names %q: ...%s...", where, m, body[max(0, i-80):min(len(body), i+80)])
			}
		}
	}
	for _, p := range hiddenRoutes {
		res, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d%s", a.Port(), p))
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(res.Body)
		res.Body.Close()
		check(p, string(b))
	}
	a.mu.Lock()
	a.saveHistory()
	a.mu.Unlock()
	b, err := os.ReadFile(filepath.Join(a.o.Home, ".config", "kulis", "history.json"))
	if err != nil || !json.Valid(b) {
		t.Fatalf("history.json: %v", err)
	}
	check("history.json", string(b))
}

// A session learned to be hidden only after its first events (its hidden parent is read later) must leave no trace:
// its edit conflicts and replay frames stayed in insights and still named its files.
func TestLateHiddenSessionLeavesNoTrace(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	file := "/w/secretproj/zzmarker.go"
	var evs []event.Event
	for i, sid := range []string{"hid-c1", "hid-c2"} {
		ts := now - 60000 + float64(i)*1000
		evs = append(evs,
			event.Event{Key: sid + ":s", Harness: "claude", SessionID: sid, ParentSessionID: "hid-p", Ts: ts, Type: "session"},
			event.Event{Key: sid + ":m", Harness: "claude", SessionID: sid, Ts: ts, Type: "message", Role: "user", Text: "zzmarker please"},
			event.Event{Key: sid + ":t", Harness: "claude", SessionID: sid, Ts: ts, Type: "tool", CallID: sid, Tool: &event.Tool{Name: "Edit", Summary: "zzmarker.go", Files: []string{file}}},
			event.Event{Key: sid + ":u", Harness: "claude", SessionID: sid, Ts: ts, Type: "usage", Model: "claude-sonnet-4-5", Tokens: &event.Tokens{In: 10, Out: 5}})
	}
	a.ingestLocked(evs)
	a.ingestLocked([]event.Event{{Key: "hid-p:s", Harness: "claude", SessionID: "hid-p", Ts: now - 50000, Type: "session", Cwd: "/w/secretproj"}})
	assertNoTrace(t, a, "zzmarker", "secretproj", "hid-c1", "hid-c2", "hid-p")
}
