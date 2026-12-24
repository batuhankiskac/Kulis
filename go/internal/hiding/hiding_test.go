package hiding

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
	"time"

	"kulis/internal/event"
	"kulis/internal/hidden"
	"kulis/internal/project"
	"kulis/internal/store"
)

func newGate(t *testing.T, home string, r project.Options, cfg hidden.Config) *Gate {
	t.Helper()
	r.Guard = func(string, string) error { return nil }
	return New(Options{Config: hidden.LoadResult{Config: cfg}, Home: home, Resolver: project.New(r), Store: store.New(store.Options{}), Settled: func([]string) {}})
}

func in(id, cwd string) event.Event {
	return event.Event{Key: id, Harness: "claude", SessionID: id, Type: "session", Cwd: cwd}
}

func passed(g *Gate, evs ...event.Event) string {
	out := []string{}
	visible, _ := g.Pass(evs)
	for _, ev := range visible {
		out = append(out, ev.SessionID)
	}
	return fmt.Sprint(out)
}

func TestNothingConfiguredHidesNothing(t *testing.T) {
	g := New(Options{})
	g.BeginScan(true)
	if got := passed(g, in("a", ""), in("b", "/w/x")); g.Active() || got != "[a b]" || len(g.EndScan()) != 0 {
		t.Errorf("passed %s", got)
	}
	if v := g.Scrub("sessions", []any{"x"}); len(v.([]any)) != 1 {
		t.Error("a section was changed")
	}
}

// R98-A2: a name on the way to the home folder says nothing about the project.
func TestHomeFolderIsNoProject(t *testing.T) {
	g := newGate(t, "/home/open", project.Options{NoFsAccess: true}, hidden.Config{Projects: []string{"open"}})
	if g.underHiddenName("/home/open/gone/sub") || !g.underHiddenName("/home/open/open/sub") {
		t.Error("the home folder counts as a project folder")
	}
}

// R100-A2: an answer without the repository of the folder is not kept.
func TestUnsureAnswerIsNotKept(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	g := newGate(t, "/home/demo", project.Options{Wait: 20 * time.Millisecond, Stat: func(p string) (project.StatInfo, error) {
		if filepath.Base(p) == ".git" {
			<-release
			return project.StatInfo{}, fs.ErrNotExist
		}
		return project.StatInfo{IsDir: true}, nil
	}}, hidden.Config{Projects: []string{"secretproj"}})
	if got := passed(g, in("hid", "/home/demo/secretproj/api/src"), in("vis", "/home/demo/other/src")); got != "[vis]" {
		t.Errorf("passed %s", got)
	}
	if len(g.folders) != 0 {
		t.Errorf("an unsure answer was kept: %v", g.folders)
	}
}

// A bug in the matching hides the folder this time, and is asked again.
func TestPanicWhileMatchingHides(t *testing.T) {
	g := newGate(t, "/home/demo", project.Options{NoFsAccess: true}, hidden.Config{Projects: []string{"secretproj"}})
	ok := g.resolver
	g.resolver = nil
	if !g.cwdIsHidden("/w/open") || len(g.folders) != 0 {
		t.Errorf("shown or kept after a panic: %v", g.folders)
	}
	g.resolver = ok
	if g.cwdIsHidden("/w/open") {
		t.Error("still hidden")
	}
}

// R101-D2: the disk of a hidden path did not answer at the start. Its link is followed later, and answers given before
// that do not stay.
func TestHiddenLinkIsFollowedLater(t *testing.T) {
	w, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	one, link := filepath.Join(w, "disk", "one"), filepath.Join(w, "alias")
	if err := os.MkdirAll(one, 0o755); err != nil {
		t.Fatal(err)
	}
	g := newGate(t, w, project.Options{}, hidden.Config{Projects: []string{}, Paths: []string{filepath.ToSlash(link)}}) // the link is not there yet
	if got := passed(g, in("s1", one)); got != "[s1]" {
		t.Fatalf("passed %s", got)
	}
	if err := os.Symlink(filepath.Join(w, "disk"), link); err != nil {
		t.Skip("no symbolic links here")
	}
	g.links = []string{filepath.ToSlash(link)} // as after a lookup without an answer
	if visible, hide := g.Pass([]event.Event{in("s1", one)}); len(visible) != 0 || fmt.Sprint(hide) != "[s1]" {
		t.Errorf("passed %v, to hide %v", visible, hide)
	}
	if len(g.links) != 0 {
		t.Errorf("still asked: %v", g.links)
	}
}

// During a scan a session waits until its folder and its parent are read. One that is dropped meanwhile does not come back.
func TestScanHoldsSessionsNotYetMatched(t *testing.T) {
	g := newGate(t, "/home/demo", project.Options{NoFsAccess: true}, hidden.Config{Projects: []string{"secretproj"}})
	child := func(id, parent string) event.Event {
		ev := in(id, "/w/lib")
		ev.ParentSessionID = parent
		return ev
	}
	g.BeginScan(true)
	if got := passed(g, child("c1", "hid"), child("c2", "vis"), child("c3", "late"), in("gone", ""), in("top", "/w/open")); got != "[top]" {
		t.Errorf("passed %s", got)
	}
	g.ForgetSession("gone")
	if got := passed(g, in("vis", "/w/open")); got != "[c2 vis]" {
		t.Errorf("passed %s after the visible parent", got)
	}
	if got := passed(g, in("hid", "/w/secretproj")); got != "[]" || !g.Has("c1") {
		t.Errorf("passed %s after the hidden parent", got)
	}
	if rest := g.EndScan(); len(rest) != 1 || rest[0].SessionID != "c3" {
		t.Errorf("released %v", rest)
	}
}
