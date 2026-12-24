package app

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"kulis/internal/event"
	"kulis/internal/jsx"
	"kulis/internal/project"
)

// R98-A2: the repository of a session is found through its folder. When that is gone (deleted, moved, a disk that is not
// there), a session from a folder inside a hidden project must stay hidden.
func TestHiddenProjectWhoseFolderIsGone(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj","open"]}`)
	now := jsx.NowMs()
	w := t.TempDir()
	there := filepath.Join(w, "secretproj-notes", "sub")
	inside := filepath.Join(w, "open", "own")
	for _, d := range []string{there, filepath.Join(inside, ".git")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	ev := func(id, cwd string) event.Event {
		return event.Event{Key: id, Harness: "claude", SessionID: id, Ts: now, Type: "message", Role: "user", Text: "zzmarker", Cwd: cwd}
	}
	a.ingestLocked([]event.Event{
		ev("hid-1", filepath.Join(w, "secretproj", "packages", "api")),
		ev("hid-2", `/w/SecretProj/packages/api`),
		ev("vis-gone", filepath.Join(w, "other", "packages")),
		ev("vis-near", there),
		ev("vis-own-repo", inside), // a repository of its own, and there to prove it
	})
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, s := range a.store.List() {
		if s.ID == "hid-1" || s.ID == "hid-2" {
			t.Errorf("%s of a hidden project is shown", s.ID)
		}
	}
	for _, id := range []string{"vis-gone", "vis-near", "vis-own-repo"} {
		if a.store.Get(id) == nil {
			t.Errorf("%s is not shown", id)
		}
	}
	a.o.Home = "/home/open" // a name on the way to the home folder says nothing about the project
	if a.underHiddenName("/home/open/gone/sub") || !a.underHiddenName("/home/open/open/sub") {
		t.Error("the home folder counts as a project folder")
	}
}

// R98-A3: a session folder on a network share that does not answer must not stall the dashboard, and a hidden project
// there stays hidden.
func TestDeadSessionFolderDoesNotStallRequests(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	gate := make(chan struct{})
	defer close(gate)
	a.mu.Lock()
	a.x.resolver = project.New(project.Options{
		Guard: func(string, string) error { return nil },
		Stat:  func(string) (project.StatInfo, error) { <-gate; return project.StatInfo{}, os.ErrNotExist },
	})
	a.mu.Unlock()
	now := jsx.NowMs()
	go a.ingestLocked([]event.Event{
		{Key: "a", Harness: "claude", SessionID: "vis-1", Ts: now, Type: "message", Role: "user", Cwd: "/net/open/sub"},
		{Key: "b", Harness: "claude", SessionID: "hid-1", Ts: now, Type: "message", Role: "user", Cwd: "/net/secretproj/sub"},
	})
	time.Sleep(50 * time.Millisecond)
	c := http.Client{Timeout: 10 * time.Second}
	res, err := c.Get(fmt.Sprintf("http://127.0.0.1:%d/api/snapshot", a.Port()))
	if err != nil {
		t.Fatal("no answer while a session folder does not respond")
	}
	res.Body.Close()
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.store.Get("vis-1") == nil || a.store.Get("hid-1") != nil {
		t.Errorf("shown: open %v, hidden %v", a.store.Get("vis-1") != nil, a.store.Get("hid-1") != nil)
	}
}

// R98-A4: the eviction order of the branch hints must not keep sessions that are gone.
func TestForgottenSessionsLeaveNoBranchOrder(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	a.mu.Lock()
	defer a.mu.Unlock()
	for i := 0; i < 50; i++ {
		id := fmt.Sprint("s", i%5)
		a.ingest([]event.Event{{Key: fmt.Sprint("k", i), Harness: "claude", SessionID: id, Ts: jsx.NowMs(), Type: "message", Role: "user", Branch: "main"}})
		a.forgetSession(id)
	}
	if n := len(a.x.branchOrder); n != len(a.x.branchHints) {
		t.Errorf("%d entries in the order for %d hints", n, len(a.x.branchHints))
	}
}
