package app

import (
	"encoding/json"
	"fmt"
	"io/fs"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/project"
)

// R100-A1: a session with more events than the registry holds back must still find its model and folder, which are in
// another file.
func TestLongSessionFindsItsModelAndFolder(t *testing.T) {
	now := time.Now().Add(-time.Hour)
	ts := now.UTC().Format(time.RFC3339)
	const calls = 25_000
	a := startHome(t, func(home string) {
		dir := filepath.Join(home, ".cline", "data", "sessions", "task1")
		cwd, _ := json.Marshal(filepath.Join(home, "acme-api"))
		writeFileAt(t, filepath.Join(dir, "task1.json"), `{"session_id":"task1","started_at":"`+ts+`","cwd":`+string(cwd)+`,"model":"claude-sonnet-4-5","provider":"anthropic"}`, now)
		var b strings.Builder
		b.WriteString(`{"messages":[`)
		for i := range calls {
			if i > 0 {
				b.WriteByte(',')
			}
			fmt.Fprintf(&b, `{"role":"assistant","id":"m%d","ts":"%s","metrics":{"inputTokens":1000,"outputTokens":500},"content":[]}`, i, ts)
		}
		b.WriteString(`]}`)
		writeFileAt(t, filepath.Join(dir, "task1.messages.json"), b.String(), now.Add(5*time.Second))
	})
	list := getJSON(t, a.Port(), "/api/snapshot")["sessions"].([]any)
	if len(list) != 1 {
		t.Fatalf("sessions = %d", len(list))
	}
	if c := list[0].(map[string]any)["cost"].(map[string]any); c["basis"] != "notional" || c["apiEquivalentUsd"].(float64) <= 0 {
		t.Errorf("cost = %v", c)
	}
}

// R100-A2: while the repository of a folder cannot be looked up, the folder is matched by the names on its path, and
// the answer is not kept.
func TestHiddenProjectWhoseLookupIsGivenUp(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	release := make(chan struct{})
	defer close(release)
	a.mu.Lock()
	a.x.resolver = project.New(project.Options{Wait: 20 * time.Millisecond, Guard: func(string, string) error { return nil },
		Stat: func(p string) (project.StatInfo, error) {
			if filepath.Base(p) == ".git" {
				<-release
				return project.StatInfo{}, fs.ErrNotExist
			}
			return project.StatInfo{IsDir: true}, nil
		}})
	a.mu.Unlock()
	now := jsx.NowMs()
	ses := func(id string, cwd ...string) event.Event {
		return event.Event{Key: id, Harness: "claude", SessionID: id, Ts: now, Type: "session", Title: id, Cwd: filepath.Join(append([]string{a.o.Home}, cwd...)...)}
	}
	a.ingestLocked([]event.Event{ses("zzmarker-1", "secretproj", "api", "src"), ses("vis-1", "other", "src")})
	assertNoTrace(t, a, "zzmarker")
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.store.Get("vis-1") == nil {
		t.Error("a session of another project is missing")
	}
	if len(a.x.hiddenCwdMemo) != 0 {
		t.Errorf("an unsure answer was kept: %v", a.x.hiddenCwdMemo)
	}
}

// R100-A4: with thousands of sessions the recorded branch of the ones read first, which are the newest, must be kept.
func TestBranchesOfManySessions(t *testing.T) {
	a := startHidden(t, `{"projects":[]}`)
	now := jsx.NowMs()
	var evs []event.Event
	for i := range 6000 {
		id := fmt.Sprintf("s-%d", i)
		evs = append(evs, event.Event{Key: id, Harness: "claude", SessionID: id, Ts: now - float64(i)*1000, Type: "session", Cwd: "/w/acme", Branch: "topic-" + id})
	}
	a.ingestLocked(evs)
	a.mu.Lock()
	defer a.mu.Unlock()
	if b, _ := a.branchOf("s-0", &project.Project{Root: "/w/acme"}); b != "topic-s-0" {
		t.Errorf("branch of the newest session = %q", b)
	}
}
