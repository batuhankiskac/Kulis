package app

import (
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"kulis/internal/event"
	"kulis/internal/jsx"
)

// Regression tests for bug-hunt round 101, reviewer A (see .bughunt/ledger.md).

// testRun is one test command with its result, in cwd.
func testRun(sid, call, cwd, command string, ts float64, ok bool) []event.Event {
	ev := func(typ string) event.Event {
		return event.Event{Key: sid + ":" + call + ":" + typ, Harness: "claude", SessionID: sid, Ts: ts, Type: typ, CallID: call, Cwd: cwd}
	}
	tool, res := ev("tool"), ev("tool_result")
	tool.Tool = &event.Tool{Name: "Bash", Summary: command}
	res.OK = &ok
	return []event.Event{tool, res}
}

// testRows is project -> "pass/fail, last command" of /api/tests.
func testRows(t *testing.T, a *App) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, p := range getJSON(t, a.Port(), "/api/tests")["projects"].([]any) {
		m := p.(map[string]any)
		last := "none"
		if l, ok := m["lastTest"].(map[string]any); ok {
			last = l["command"].(string)
		}
		out[m["project"].(string)] = fmt.Sprintf("%v/%v %s", m["pass"], m["fail"], last)
	}
	return out
}

// R101-A1: a session that moves into a hidden project takes its own test runs along, those of every folder it was in,
// and leaves the runs of the other sessions there.
func TestHiddenSessionTakesOnlyItsOwnTestRuns(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	a.ingestLocked(testRun("vis", "c1", "/w/two", "npm test", now-9000, true))
	a.ingestLocked(testRun("hid-c1", "c1", "/w/one", "npm test zzmarker-one", now-8000, false))
	a.ingestLocked(testRun("hid-c1", "c2", "/w/two", "npm test zzmarker-two", now-7000, false))
	if got := testRows(t, a); len(got) != 2 {
		t.Fatalf("the runs are not listed: %v", got)
	}
	a.ingestLocked([]event.Event{cwdEvent("hid-c1", "/w/secretproj")})
	if got, want := fmt.Sprint(testRows(t, a)), fmt.Sprint(map[string]string{"two": "1/0 npm test"}); got != want {
		t.Errorf("test runs: %s, want %s", got, want)
	}
	assertNoTrace(t, a, "zzmarker", "secretproj", "hid-c1")
}

// R101-A2: test runs and search hits belong to the folder the session was in at that time, also when a start reads the
// whole transcript in one batch.
func TestTestRunsAndSearchKeepTheirFolder(t *testing.T) {
	now := jsx.NowMs()
	evs := append(testRun("s", "c1", "/w/one", "npm test alpha", now-9000, true), testRun("s", "c2", "/w/two", "npm test beta", now-8000, false)...)
	whole, lines := startHidden(t, `{}`), startHidden(t, `{}`)
	whole.ingestLocked(evs)
	for i := range evs {
		lines.ingestLocked(evs[i : i+1])
	}
	want := fmt.Sprint(map[string]string{"one": "1/0 npm test alpha", "two": "0/1 npm test beta"})
	for name, a := range map[string]*App{"whole": whole, "lines": lines} {
		if got := fmt.Sprint(testRows(t, a)); got != want {
			t.Errorf("%s: test runs %s, want %s", name, got, want)
		}
		hits := getJSON(t, a.Port(), "/api/search?q=alpha")["results"].([]any)
		if len(hits) != 1 || hits[0].(map[string]any)["project"] != "one" {
			t.Errorf("%s: search hits %v, want one of project one", name, hits)
		}
	}
}

// R101-A3: a worktree of a submodule belongs to that submodule, not only to the repository around it.
func TestWorktreeOfAHiddenSubmoduleIsHidden(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	w := realTemp(t)
	super := filepath.Join(w, "super")
	mkdirs(t, filepath.Join(super, ".git"))
	hid, vis := filepath.Join(w, "wt", "fix-a"), filepath.Join(w, "wt", "fix-b")
	for dir, sub := range map[string]string{hid: "secretproj", vis: "open"} {
		putFile(t, filepath.Join(dir, ".git"), "gitdir: "+filepath.ToSlash(filepath.Join(super, ".git", "modules", "libs", sub, "worktrees", filepath.Base(dir)))+"\n")
	}
	a.ingestLocked([]event.Event{cwdEvent("hid", hid), cwdEvent("vis", vis)})
	assertShown(t, a, map[string]bool{"hid": false, "vis": true})
}

// R101-A3: a hidden path inside a repository is hidden in the worktrees of that repository too.
func TestHiddenPathInAWorktreeIsHidden(t *testing.T) {
	w := realTemp(t)
	main, wt := filepath.Join(w, "open"), filepath.Join(w, "wt", "fix-a")
	a := startHidden(t, `{"paths":["`+filepath.ToSlash(filepath.Join(main, "clients", "zz"))+`"]}`)
	mkdirs(t, filepath.Join(main, ".git"), filepath.Join(wt, "clients", "zz", "src"), filepath.Join(wt, "clients", "other"))
	putFile(t, filepath.Join(wt, ".git"), "gitdir: "+filepath.ToSlash(filepath.Join(main, ".git", "worktrees", "fix-a"))+"\n")
	sub := filepath.Join(wt, "clients", "zz", "lib") // a submodule in the worktree
	putFile(t, filepath.Join(sub, ".git"), "gitdir: "+filepath.ToSlash(filepath.Join(main, ".git", "worktrees", "fix-a", "modules", "clients", "zz", "lib"))+"\n")
	a.ingestLocked([]event.Event{cwdEvent("hid", filepath.Join(wt, "clients", "zz")), cwdEvent("hid-src", filepath.Join(wt, "clients", "zz", "src")),
		cwdEvent("hid-sub", sub), cwdEvent("vis", filepath.Join(wt, "clients", "other")), cwdEvent("vis-root", wt)})
	assertShown(t, a, map[string]bool{"hid": false, "hid-src": false, "hid-sub": false, "vis": true, "vis-root": true})
}

// R101-A4: leaving out the sessions of a hidden project must not cost a walk over all calls each.
func TestManyHiddenSessionsNextToMuchUsage(t *testing.T) {
	a := startHidden(t, `{"projects":["secretproj"]}`)
	now := jsx.NowMs()
	var calls, hidden []event.Event
	for i := range 10_000 {
		calls = append(calls, event.Event{Key: fmt.Sprint("u", i), Harness: "claude", SessionID: "vis", Ts: now - float64(i), Type: "usage", Cwd: "/w/open",
			Model: "zz-local", Provider: "zz", Tokens: &event.Tokens{In: 10}})
	}
	for i := range 6000 {
		hidden = append(hidden, cwdEvent(fmt.Sprint("hid", i), "/w/secretproj"))
	}
	t0 := time.Now()
	a.ingestLocked(calls)
	t1 := time.Now()
	a.ingestLocked(hidden)
	if counted, left := t1.Sub(t0), time.Since(t1); left > counted {
		t.Errorf("leaving out 6000 sessions took %v, counting 10000 calls %v", left, counted)
	} else {
		t.Logf("left out in %v, counted in %v", left, counted)
	}
}
